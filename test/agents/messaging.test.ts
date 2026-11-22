/**
 * messaging.test.ts — Actor-based communication: Ask (blocking), Send
 * (fire-and-forget), Reply, in every direction (parent ↔ child, sibling ↔
 * sibling), addressed by "parent" or agent id.
 *
 * Delivery is faked at its two ports: the parent's pi.sendMessage (parent
 * target) and the manager's steer/continue seam (agent target).
 */
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import type { AgentManager } from "../../src/agents/agent-manager.js";
import { makeAgentRecord, fakeCtx, shellMock } from "../fixtures.js";
import { defaultSessionManager } from "../mock-utils.js";
import { asAgentSession, asExtensionAPI } from "../pi-boundaries.js";
import { withSubagentParent, type SubagentParentContext } from "../../src/agents/subagent-context.js";

const mocks = vi.hoisted(() => ({
  sendMessage: vi.fn<ExtensionAPI["sendMessage"]>(),
  isIdle: vi.fn(() => false),
  steer: vi.fn<AgentManager["steer"]>(),
  getRecord: vi.fn<AgentManager["getRecord"]>(),
  promoteToBackground: vi.fn(),
  listAgents: vi.fn<AgentManager["listAgents"]>(),
  matchAgents: vi.fn<AgentManager["matchAgents"]>(),
}));

vi.mock("../../src/shell.js", () =>
  shellMock({
    pi: { sendMessage: mocks.sendMessage },
    sessionCtx: { isIdle: mocks.isIdle },
    manager: {
      steer: mocks.steer,
      getRecord: mocks.getRecord,
      listAgents: mocks.listAgents,
      matchAgents: mocks.matchAgents,
    },
    store: { agent: { agentStatusLimit: 8 }, workflows: { enabled: false } },
  }),
);

import extension from "../../src/index.js";
import { registerTools } from "../../src/registration.js";
import { setPiInstance, setSessionCtx } from "../../src/shell.js";
import { ASK_TIMEOUT_MS } from "../../src/agents/messaging.js";

type ToolDefinition = {
  name: string;
  parameters: { properties?: Record<string, unknown> };
  execute: (
    toolCallId: string,
    params: Record<string, unknown>,
    signal: AbortSignal | undefined,
    onUpdate: unknown,
    ctx: ExtensionToolContext,
  ) => Promise<unknown>;
};

const registerTool = vi.fn<ExtensionAPI["registerTool"]>();
const child = asExtensionAPI({ registerTool });
let childParent: SubagentParentContext;
const senderCtx: ExtensionToolContext = {
  ...fakeCtx(),
  tools: [],
  executeTool: vi.fn<ExtensionToolContext["executeTool"]>(),
};

let parentRegisterTool: ReturnType<typeof vi.fn>;
let parentRegisterMessageRenderer: ReturnType<typeof vi.fn>;

/** A ctx whose session has the given id (for Reply's addressed-to check). */
function ctxWithSessionId(sessionId: string): ExtensionToolContext {
  return {
    ...fakeCtx({ sessionManager: { ...defaultSessionManager(), getSessionId: vi.fn(() => sessionId) } }),
    tools: [],
    executeTool: vi.fn(),
  };
}

function toolFrom(register: ReturnType<typeof vi.fn>, name: string): ToolDefinition {
  const definition = register.mock.calls.map(([definition]) => definition).find((tool) => tool.name === name) as
    | ToolDefinition
    | undefined;
  if (!definition) throw new Error(`Tool ${name} not registered`);
  return definition;
}

function ask(params: Record<string, unknown>, signal?: AbortSignal) {
  return toolFrom(registerTool, "Ask").execute("call-1", params, signal, undefined, senderCtx);
}

function send(params: Record<string, unknown>) {
  return toolFrom(registerTool, "Send").execute("call-2", params, undefined, undefined, senderCtx);
}

function reply(params: Record<string, unknown>, ctx: ExtensionToolContext = senderCtx) {
  return toolFrom(registerTool, "Reply").execute("call-3", params, undefined, undefined, ctx);
}

function parentAsk(params: Record<string, unknown>) {
  return toolFrom(parentRegisterTool, "Ask").execute("call-4", params, undefined, undefined, senderCtx);
}

function parentSend(params: Record<string, unknown>) {
  return toolFrom(parentRegisterTool, "Send").execute("call-5", params, undefined, undefined, senderCtx);
}

/** The last pi.sendMessage payload, typed for the shapes this suite sends. */
function parentPayload() {
  const [raw, delivery] = mocks.sendMessage.mock.calls.at(-1)!;
  return {
    payload: raw as { customType: string; content: string; details: { requestId?: string; sender?: string } },
    delivery: delivery as { deliverAs: string; triggerTurn: boolean },
  };
}

function resultText(result: { content: { type: string; text?: string }[] }): string {
  const first = result.content[0];
  if (first.type !== "text" || !first.text) throw new Error("Expected text result");
  return first.text;
}

/** A settled agent record with a live session, as the manager would retain one. */
function settledRecord(sessionId = "agent-session-1") {
  return makeAgentRecord({
    id: "abc123de-4000-400",
    lifecycle: { status: "completed", completedAt: 5000 },
    execution: {
      settled: true,
      settlementCount: 1,
      session: asAgentSession({ sessionId, isStreaming: false }),
    },
  });
}

beforeEach(async () => {
  vi.clearAllMocks();
  mocks.isIdle.mockReturnValue(false);
  mocks.steer.mockResolvedValue(true);
  mocks.getRecord.mockReturnValue(undefined);
  mocks.promoteToBackground.mockReset();
  mocks.listAgents.mockReturnValue([]);
  mocks.matchAgents.mockReturnValue([]);
  const parentPi = asExtensionAPI({ sendMessage: mocks.sendMessage });
  const parentCtx = fakeCtx({ isIdle: mocks.isIdle });
  setPiInstance(parentPi);
  setSessionCtx(parentCtx);
  childParent = {
    pi: parentPi,
    ctx: parentCtx,
    manager: {
      getRecord: mocks.getRecord,
      listAgents: mocks.listAgents,
      matchAgents: mocks.matchAgents,
      steer: mocks.steer,
    },
    agentId: "97a7e0e6-4000-400",
    agentStatusLimit: 8,
    onBackgroundPromotion: mocks.promoteToBackground,
  };
  parentRegisterTool = vi.fn<ExtensionAPI["registerTool"]>();
  parentRegisterMessageRenderer = vi.fn<ExtensionAPI["registerMessageRenderer"]>();
  registerTools(
    asExtensionAPI({
      registerTool: parentRegisterTool,
      registerMessageRenderer: parentRegisterMessageRenderer,
      registerCommand: vi.fn(),
    }),
  );
  await withSubagentParent(childParent, () => extension(child));
});

describe("registration", () => {
  it("registers Ask, Reply, and Send in both shells plus AgentStatus", () => {
    for (const register of [registerTool, parentRegisterTool]) {
      const names = register.mock.calls.map(([definition]) => definition.name);
      expect(names).toEqual(expect.arrayContaining(["Ask", "Reply", "Send", "AgentStatus"]));
    }
  });

  it("names the target actor in Ask and Send parameters", () => {
    for (const register of [registerTool, parentRegisterTool]) {
      expect(toolFrom(register, "Ask").parameters.properties).toHaveProperty("to");
      expect(toolFrom(register, "Send").parameters.properties).toHaveProperty("to");
    }
    expect(toolFrom(registerTool, "Ask").parameters.properties?.to).toMatchObject({
      description: expect.stringContaining('"parent"'),
    });
  });

  it("registers the subagent-ask message renderer in the parent shell", () => {
    const renderedTypes = parentRegisterMessageRenderer.mock.calls.map(([type]) => type);
    expect(renderedTypes).toContain("subagent-ask");
  });
});

describe("Ask → parent", () => {
  it("sends a subagent-ask to a busy parent, blocks, and resolves with the reply", async () => {
    const pending = ask({ to: "parent", question: "  Ship it or not? " });

    expect(mocks.sendMessage).toHaveBeenCalledOnce();
    const { payload, delivery } = parentPayload();
    expect(payload.customType).toBe("subagent-ask");
    expect(payload.content).toContain('Ask from "test-session"');
    expect(payload.content).toContain("Ship it or not?");
    expect(payload.content).toContain(payload.details.requestId!);
    expect(payload.details.sender).toBe("test-session");
    expect(delivery).toMatchObject({ deliverAs: "steer", triggerTurn: true });

    const replyResult = await reply({ request_id: payload.details.requestId!, answer: "Ship it" });
    expect(resultText(replyResult as never)).toBe("Reply delivered to test-session");

    const askResult = (await pending) as { content: { type: string; text?: string }[] };
    expect(resultText(askResult)).toBe("Reply from parent: Ship it");
  });

  it("wakes an idle parent instead of dropping steering input", async () => {
    mocks.isIdle.mockReturnValue(true);
    const pending = ask({ to: "parent", question: "Idle question" });
    expect(parentPayload().delivery).toMatchObject({ deliverAs: "followUp", triggerTurn: true });
    const id = parentPayload().payload.details.requestId!;
    await reply({ request_id: id, answer: "ok" });
    await pending;
  });

  it("promotes the child to background before asking", async () => {
    const pending = ask({ to: "parent", question: "Need a decision" });
    expect(mocks.promoteToBackground).toHaveBeenCalled();
    const id = parentPayload().payload.details.requestId!;
    await reply({ request_id: id, answer: "ok" });
    await pending;
  });

  it("rejects an empty question without sending", async () => {
    await expect(ask({ to: "parent", question: "   " })).rejects.toThrow("question is required");
    expect(mocks.sendMessage).not.toHaveBeenCalled();
  });

  it("surfaces a delivery failure instead of blocking out the timeout", async () => {
    mocks.sendMessage.mockImplementationOnce(() => {
      throw new Error("Parent disposed");
    });
    await expect(ask({ to: "parent", question: "Help" })).rejects.toThrow("Parent disposed");
    // The failed ask leaves no pending entry behind.
    await expect(reply({ request_id: "anything", answer: "late" })).rejects.toThrow(/No pending ask/);
  });

  it("does not deliver when the run is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(ask({ to: "parent", question: "Too late" }, controller.signal)).rejects.toThrow(/aborted/);
    expect(mocks.sendMessage).not.toHaveBeenCalled();
  });

  it("cancels the pending ask when the run aborts", async () => {
    const controller = new AbortController();
    const pending = ask({ to: "parent", question: "Abort me" }, controller.signal);
    const settled = pending.catch((err: unknown) => err); // attach before the rejection lands
    const id = parentPayload().payload.details.requestId!;
    controller.abort();
    const err = (await settled) as Error;
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toMatch(/aborted/);
    await expect(reply({ request_id: id, answer: "late" })).rejects.toThrow(/No pending ask/);
  });

  it("times out an unanswered ask with a clean error", async () => {
    vi.useFakeTimers();
    try {
      const pending = ask({ to: "parent", question: "Nobody home" });
      const settled = pending.catch((err: unknown) => err);
      const id = parentPayload().payload.details.requestId!;
      await vi.advanceTimersByTimeAsync(ASK_TIMEOUT_MS);
      expect((await settled) as Error).toMatchObject({
        message: "The target did not answer within 30 minutes.",
      });
      await expect(reply({ request_id: id, answer: "late" })).rejects.toThrow(/No pending ask/);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("Ask → agent", () => {
  it("delivers through the manager, blocks, and resolves with the target's reply", async () => {
    const target = settledRecord();
    mocks.matchAgents.mockReturnValue([target]);
    const pending = parentAsk({ to: "abc123de", question: "Which branch?" });

    expect(mocks.steer).toHaveBeenCalledOnce();
    const [steeredId, steeredText] = mocks.steer.mock.calls[0]!;
    expect(steeredId).toBe(target.id);
    expect(steeredText).toContain('Ask from "test-session"');
    expect(steeredText).toContain("Which branch?");
    expect(steeredText).toMatch(/Request ID: [0-9a-f-]+ — answer with the Reply tool/);

    // The reply must come from the target's session.
    const id = /Request ID: ([0-9a-f-]+)/.exec(steeredText)![1];
    const targetCtx = ctxWithSessionId("agent-session-1");
    const replyResult = await reply({ request_id: id, answer: "main" }, targetCtx);
    expect(resultText(replyResult as never)).toBe("Reply delivered to test-session");

    // The boundary-cast session has no sessionManager, so the label falls back to the short id.
    const askResult = (await pending) as { content: { type: string; text?: string }[] };
    expect(resultText(askResult)).toBe("Reply from abc123de: main");
  });

  it("fails cleanly when the manager cannot deliver", async () => {
    const target = settledRecord();
    mocks.matchAgents.mockReturnValue([target]);
    mocks.steer.mockResolvedValueOnce(false);
    const pending = parentAsk({ to: "abc123de", question: "Unreachable?" });
    const settled = pending.catch((err: unknown) => err);
    const err = (await settled) as Error;
    expect(err.message).toMatch(/Failed to deliver ask to agent abc123de/);
  });

  it("refuses to ask a workflow run, queueing nothing", async () => {
    const target = makeAgentRecord({
      id: "abc123de-4000-400",
      display: { type: "audit" },
      lifecycle: { status: "running" },
      workflow: { name: "audit", prompt: "audit the diff", remoteId: "wf-1", progress: [] },
    });
    mocks.matchAgents.mockReturnValue([target]);
    const pending = parentAsk({ to: "abc123de", question: "Status?" });
    const err = (await pending.catch((e: unknown) => e)) as Error;
    expect(err.message).toMatch(`Workflow run abc123de cannot be asked`);
    expect(mocks.steer).not.toHaveBeenCalled();
  });
});

describe("Send → parent", () => {
  it("submits a subagent-message to a busy parent with the sender's agent data", async () => {
    const record = makeAgentRecord({
      id: "97a7e0e6-4000-400",
      display: { type: "general-purpose", description: "Add cancellable build subprocess scopes" },
      execution: {
        session: asAgentSession({
          sessionManager: senderCtx.sessionManager,
          model: senderCtx.model,
          thinkingLevel: "high",
        }),
      },
    });
    mocks.getRecord.mockReturnValue(record);
    const result = await send({ to: "parent", message: "  Need guidance\n" });

    expect(mocks.sendMessage).toHaveBeenCalledOnce();
    const { payload, delivery } = parentPayload();
    expect(payload.customType).toBe("subagent-message");
    expect(payload.content).toContain("Need guidance");
    expect(payload.details).toMatchObject({
      sender: "test-session",
      type: record.display.type,
      description: record.display.description,
      modelName: "Test Model",
      modelId: "model",
      thinkingLevel: "high",
    });
    expect(delivery).toMatchObject({ deliverAs: "steer", triggerTurn: true });
    expect(mocks.steer).not.toHaveBeenCalled();
    expect(mocks.promoteToBackground).toHaveBeenCalled();
    expect(resultText(result as never)).toBe("Submitted to parent; delivery is not acknowledged");
  });

  it("wakes an idle parent instead of dropping steering input", async () => {
    mocks.isIdle.mockReturnValue(true);
    await send({ to: "parent", message: "Ready for review" });
    expect(mocks.sendMessage.mock.calls[0]?.[1]).toEqual({ deliverAs: "followUp", triggerTurn: true });
  });

  it("does not redirect an old child's message into a replacement parent runtime", async () => {
    const replacement = vi.fn<ExtensionAPI["sendMessage"]>();
    setPiInstance(asExtensionAPI({ sendMessage: replacement }));
    setSessionCtx(fakeCtx({ isIdle: () => true }));
    await send({ to: "parent", message: "Still working" });
    expect(mocks.sendMessage).toHaveBeenCalledOnce();
    expect(mocks.sendMessage.mock.calls[0]?.[1]?.deliverAs).toBe("steer");
    expect(replacement).not.toHaveBeenCalled();
  });

  it("surfaces delivery failures rather than claiming success", async () => {
    mocks.sendMessage.mockImplementationOnce(() => {
      throw new Error("Parent disposed");
    });
    await expect(send({ to: "parent", message: "Help" })).rejects.toThrow("Parent disposed");
  });

  it.each([undefined, "", " \n "])("rejects an empty message %s", async (messageText) => {
    await expect(send({ to: "parent", message: messageText })).rejects.toThrow("message is required");
    expect(mocks.sendMessage).not.toHaveBeenCalled();
  });
});

describe("Send → agent", () => {
  it("steers a running target with the sender labelled", async () => {
    const target = makeAgentRecord({ id: "abc123de-4000-400" });
    mocks.matchAgents.mockReturnValue([target]);
    const result = await send({ to: "abc123de", message: " Review tests " });
    expect(mocks.steer).toHaveBeenCalledExactlyOnceWith(target.id, '[Message from "test-session"]: Review tests');
    expect(resultText(result as never)).toBe("Sent (steered)");
    expect(mocks.sendMessage).not.toHaveBeenCalled();
  });

  it("continues a settled target with a live session", async () => {
    const target = settledRecord();
    mocks.matchAgents.mockReturnValue([target]);
    const result = await send({ to: "abc123de", message: "Pick up again" });
    expect(mocks.steer).toHaveBeenCalledExactlyOnceWith(target.id, '[Message from "test-session"]: Pick up again');
    expect(resultText(result as never)).toBe("Sent (continued)");
  });

  it("reports a settled target without a live session without steering", async () => {
    const target = makeAgentRecord({
      id: "abc123de-4000-400",
      lifecycle: { status: "stopped", completedAt: 5000 },
      execution: { settled: true, settlementCount: 1, session: undefined },
    });
    mocks.matchAgents.mockReturnValue([target]);
    const result = await send({ to: "abc123de", message: "Ghost" });
    expect(mocks.steer).not.toHaveBeenCalled();
    expect(resultText(result as never)).toBe("Agent abc123de is stopped with no live session. Message not sent.");
  });

  it("surfaces a steer failure from the parent shell too", async () => {
    const target = settledRecord();
    mocks.matchAgents.mockReturnValue([target]);
    mocks.steer.mockResolvedValueOnce(false);
    await expect(parentSend({ to: "abc123de", message: "Busy" })).rejects.toThrow(
      /Failed to send message to agent abc123de/,
    );
  });

  it("refuses a workflow run, queueing nothing and confirming nothing", async () => {
    const target = makeAgentRecord({
      id: "abc123de-4000-400",
      display: { type: "audit" },
      lifecycle: { status: "running" },
      workflow: { name: "audit", prompt: "audit the diff", remoteId: "wf-1", progress: [] },
    });
    mocks.matchAgents.mockReturnValue([target]);
    await expect(send({ to: "abc123de", message: "Status?" })).rejects.toThrow(
      `Workflow run abc123de cannot be steered`,
    );
    expect(mocks.steer).not.toHaveBeenCalled();
  });
});

describe("Reply", () => {
  it("rejects a reply with no matching pending ask", async () => {
    await expect(reply({ request_id: "nope", answer: "x" })).rejects.toThrow(
      'No pending ask with request_id "nope". Pending: none',
    );
  });

  it("requires both request_id and answer", async () => {
    await expect(reply({ answer: "x" })).rejects.toThrow("request_id is required");
    await expect(reply({ request_id: "id", answer: "  " })).rejects.toThrow("answer is required");
  });

  it("refuses to answer an ask addressed to another session", async () => {
    const target = settledRecord();
    mocks.matchAgents.mockReturnValue([target]);
    const pending = parentAsk({ to: "abc123de", question: "Directed at you?" });
    const steeredText = mocks.steer.mock.calls[0]![1];
    const id = /Request ID: ([0-9a-f-]+)/.exec(steeredText)![1];
    // senderCtx is "session-1"; the ask is addressed to "agent-session-1".
    await expect(reply({ request_id: id, answer: "not me" })).rejects.toThrow(/addressed to another session/);
    const targetCtx = ctxWithSessionId("agent-session-1");
    await reply({ request_id: id, answer: "yes" }, targetCtx);
    await pending;
  });

  it("lists the pending ids when the requested one is missing", async () => {
    const p1 = ask({ to: "parent", question: "One" });
    const p2 = ask({ to: "parent", question: "Two" });
    await expect(reply({ request_id: "missing", answer: "x" })).rejects.toThrow(/Pending: .+,.+/);
    const ids = mocks.sendMessage.mock.calls.map(
      ([raw]) => (raw as { details: { requestId: string } }).details.requestId,
    );
    await reply({ request_id: ids[0]!, answer: "ok" });
    await reply({ request_id: ids[1]!, answer: "ok" });
    await Promise.all([p1, p2]);
  });
});

describe("addressing", () => {
  it("rejects a blank or missing target", async () => {
    await expect(ask({ to: "  ", question: "Q" })).rejects.toThrow("to is required");
    await expect(ask({ question: "Q" })).rejects.toThrow("to is required");
    await expect(send({ to: "", message: "M" })).rejects.toThrow("to is required");
    await expect(send({ message: "M" })).rejects.toThrow("to is required");
  });

  it("has no parent from the parent shell", async () => {
    await expect(parentAsk({ to: "parent", question: "Who is up there?" })).rejects.toThrow(/no parent/i);
  });

  it("does not let a child address itself", async () => {
    mocks.matchAgents.mockReturnValue([makeAgentRecord({ id: "97a7e0e6-4000-400" })]);
    await expect(ask({ to: "97a7e0e6", question: "Echo?" })).rejects.toThrow("You cannot message yourself.");
    await expect(send({ to: "97a7e0e6", message: "Echo?" })).rejects.toThrow("You cannot message yourself.");
  });

  it("reports an ambiguous id with the candidates", async () => {
    mocks.matchAgents.mockReturnValue([
      makeAgentRecord({ id: "abc123de-4000-400" }),
      makeAgentRecord({ id: "abc123de-5000-500" }),
    ]);
    await expect(ask({ to: "abc123de", question: "Which one?" })).rejects.toThrow(/Ambiguous agent id abc123de/);
  });

  it("reports an unknown id with the known agents", async () => {
    mocks.matchAgents.mockReturnValue([]);
    await expect(send({ to: "zzz99999", message: "Nobody" })).rejects.toThrow(
      /Agent zzz99999 not found\. Known agents: none/,
    );
  });
});

describe("child AgentStatus", () => {
  it("includes the parent's managed agent state", async () => {
    mocks.listAgents.mockReturnValue([makeAgentRecord({ id: "abc123de-4000-400" })]);
    const result = await toolFrom(registerTool, "AgentStatus").execute("status-1", {}, undefined, undefined, senderCtx);
    const output = resultText(result as never);
    expect(output).toContain("abc123de");
    expect(output).toContain("running");
  });
});

describe("cross-module-instance rendezvous", () => {
  it("resolves an ask made through one module instance with a reply through another", async () => {
    // Pi loads a fresh module instance per cwd; the promise map must survive
    // that, which only the Symbol.for global guarantees.
    vi.resetModules();
    // Vite query strings force separate module instances.
    // @ts-expect-error — query-suffixed path, no type declarations
    const instanceA = await import("../../src/agents/messaging.js?instance=a");
    // @ts-expect-error — query-suffixed path, no type declarations
    const instanceB = await import("../../src/agents/messaging.js?instance=b");
    expect(instanceA).not.toBe(instanceB);

    const parent: SubagentParentContext = {
      pi: asExtensionAPI({ sendMessage: mocks.sendMessage }),
      ctx: fakeCtx({ isIdle: mocks.isIdle }),
    };
    const pending = instanceA.executeAskTool(
      "call-1",
      { to: "parent", question: "Cross-instance?" },
      undefined,
      undefined,
      senderCtx,
      parent,
    );
    const id = parentPayload().payload.details.requestId!;
    const result = (await instanceB.executeReplyTool("call-2", { request_id: id, answer: "yes" }, senderCtx)) as {
      content: { type: string; text?: string }[];
    };
    expect(resultText(result)).toBe("Reply delivered to test-session");
    const askResult = (await pending) as { content: { type: string; text?: string }[] };
    expect(resultText(askResult)).toBe("Reply from parent: yes");
  });
});
