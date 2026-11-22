/**
 * messaging.test.ts — Actor-based communication: Tell (fire-and-forget) in
 * every direction (parent ↔ child, sibling ↔ sibling), addressed by "parent"
 * or agent id. Every delivered message carries the sender's actor id.
 *
 * Delivery is faked at its two ports: the parent's pi.sendMessage (parent
 * target) and the manager's steer/continue seam (agent target).
 */
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import type { AgentManager } from "../../src/agents/agent-manager.js";
import { makeAgentRecord, fakeCtx, shellMock } from "../fixtures.js";
import { asAgentSession, asExtensionAPI } from "../pi-boundaries.js";
import { withSubagentParent, type SubagentParentContext } from "../../src/agents/subagent-context.js";
import { getParentActorId } from "../../src/agents/actor-id.js";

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

/** The child shell's own agent id and the short form Tell messages carry. */
const CHILD_AGENT_ID = "97a7e0e6-4000-400";
const CHILD_SENDER_ID = "97a7e0e6";

type ToolDefinition = {
  name: string;
  parameters: { properties?: Record<string, unknown>; required?: string[] };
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

function toolFrom(register: ReturnType<typeof vi.fn>, name: string): ToolDefinition {
  const definition = register.mock.calls.map(([definition]) => definition).find((tool) => tool.name === name) as
    | ToolDefinition
    | undefined;
  if (!definition) throw new Error(`Tool ${name} not registered`);
  return definition;
}

function tell(params: Record<string, unknown>) {
  return toolFrom(registerTool, "Tell").execute("call-1", params, undefined, undefined, senderCtx);
}

function parentTell(params: Record<string, unknown>) {
  return toolFrom(parentRegisterTool, "Tell").execute("call-2", params, undefined, undefined, senderCtx);
}

/** The last pi.sendMessage payload, typed for the shapes this suite sends. */
function parentPayload() {
  const [raw, delivery] = mocks.sendMessage.mock.calls.at(-1)!;
  return {
    payload: raw as { customType: string; content: string; details: { sender?: string } },
    delivery: delivery as { deliverAs: string; triggerTurn: boolean },
  };
}

function resultText(result: { content: { type: string; text?: string }[] }): string {
  const first = result.content[0];
  if (first.type !== "text" || !first.text) throw new Error("Expected text result");
  return first.text;
}

/** A steer delivery: provenance header naming the sender by actor id, then the body. */
function expectSteered(targetId: string, senderId: string, body: string) {
  expect(mocks.steer).toHaveBeenCalledOnce();
  const [id, text] = mocks.steer.mock.calls[0]!;
  expect(id).toBe(targetId);
  expect(text).toContain(senderId);
  expect(text).toContain("The user did not write it.");
  expect(text).toContain(body);
}

/** A settled agent record with a live session, as the manager would retain one. */
function settledRecord() {
  return makeAgentRecord({
    id: "abc123de-4000-400",
    lifecycle: { status: "completed", completedAt: 5000 },
    execution: {
      settled: true,
      settlementCount: 1,
      session: asAgentSession({ sessionId: "agent-session-1", isStreaming: false }),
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
    agentId: CHILD_AGENT_ID,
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
  it("registers Tell and AgentStatus in both shells, and no Ask, Reply, or Send", () => {
    for (const register of [registerTool, parentRegisterTool]) {
      const names = register.mock.calls.map(([definition]) => definition.name);
      expect(names).toEqual(expect.arrayContaining(["Tell", "AgentStatus"]));
      expect(names).not.toContain("Ask");
      expect(names).not.toContain("Reply");
      expect(names).not.toContain("Send");
    }
  });

  it("names the target actor in the Tell parameter", () => {
    for (const register of [registerTool, parentRegisterTool]) {
      expect(toolFrom(register, "Tell").parameters.properties).toHaveProperty("to");
    }
    expect(toolFrom(registerTool, "Tell").parameters.properties?.to).toMatchObject({
      description: expect.stringContaining('"parent"'),
    });
  });

  it("registers the subagent-message renderer in the parent shell, and no ask renderer", () => {
    const renderedTypes = parentRegisterMessageRenderer.mock.calls.map(([type]) => type);
    expect(renderedTypes).toContain("subagent-message");
    expect(renderedTypes).not.toContain("subagent-ask");
  });
});

describe("Tell → parent", () => {
  it("submits a subagent-message carrying the sender's actor id and agent data", async () => {
    const record = makeAgentRecord({
      id: CHILD_AGENT_ID,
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
    const result = await tell({ to: "parent", message: "  Need guidance\n" });

    expect(mocks.sendMessage).toHaveBeenCalledOnce();
    const { payload, delivery } = parentPayload();
    expect(payload.customType).toBe("subagent-message");
    // Provenance header (sender + not written by the user) plus the actor id.
    expect(payload.content).toContain("The user did not write it.");
    expect(payload.content).toContain(`[Tell from ${CHILD_SENDER_ID}]: Need guidance`);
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
    await tell({ to: "parent", message: "Ready for review" });
    expect(mocks.sendMessage.mock.calls[0]?.[1]).toEqual({ deliverAs: "followUp", triggerTurn: true });
  });

  it("does not redirect an old child's message into a replacement parent runtime", async () => {
    const replacement = vi.fn<ExtensionAPI["sendMessage"]>();
    setPiInstance(asExtensionAPI({ sendMessage: replacement }));
    setSessionCtx(fakeCtx({ isIdle: () => true }));
    await tell({ to: "parent", message: "Still working" });
    expect(mocks.sendMessage).toHaveBeenCalledOnce();
    expect(mocks.sendMessage.mock.calls[0]?.[1]?.deliverAs).toBe("steer");
    expect(replacement).not.toHaveBeenCalled();
  });

  it("surfaces delivery failures rather than claiming success", async () => {
    mocks.sendMessage.mockImplementationOnce(() => {
      throw new Error("Parent disposed");
    });
    await expect(tell({ to: "parent", message: "Help" })).rejects.toThrow("Parent disposed");
  });

  it.each([undefined, "", " \n "])("rejects an empty message %s", async (messageText) => {
    await expect(tell({ to: "parent", message: messageText })).rejects.toThrow("message is required");
    expect(mocks.sendMessage).not.toHaveBeenCalled();
  });
});

describe("Tell → agent", () => {
  it("steers a running target, the message carrying the sender's actor id", async () => {
    const target = makeAgentRecord({ id: "abc123de-4000-400" });
    mocks.matchAgents.mockReturnValue([target]);
    const result = await tell({ to: "abc123de", message: " Review tests " });
    expectSteered(target.id, CHILD_SENDER_ID, "Review tests");
    expect(resultText(result as never)).toBe("Sent (steered)");
    expect(mocks.sendMessage).not.toHaveBeenCalled();
  });

  it("continues a settled target with a live session", async () => {
    const target = settledRecord();
    mocks.matchAgents.mockReturnValue([target]);
    const result = await tell({ to: "abc123de", message: "Pick up again" });
    expectSteered(target.id, CHILD_SENDER_ID, "Pick up again");
    expect(resultText(result as never)).toBe("Sent (continued)");
  });

  it("labels a parent-sent message with the parent actor id", async () => {
    const target = settledRecord();
    mocks.matchAgents.mockReturnValue([target]);
    const parentActorId = getParentActorId(senderCtx.sessionManager.getSessionId());
    const result = await parentTell({ to: "abc123de", message: "Focus on tests" });
    expectSteered(target.id, parentActorId, "Focus on tests");
    expect(resultText(result as never)).toBe("Sent (continued)");
  });

  it("reports a settled target without a live session without steering", async () => {
    const target = makeAgentRecord({
      id: "abc123de-4000-400",
      lifecycle: { status: "stopped", completedAt: 5000 },
      execution: { settled: true, settlementCount: 1, session: undefined },
    });
    mocks.matchAgents.mockReturnValue([target]);
    const result = await tell({ to: "abc123de", message: "Ghost" });
    expect(mocks.steer).not.toHaveBeenCalled();
    expect(resultText(result as never)).toBe("Agent abc123de is stopped with no live session. Message not sent.");
  });

  it("surfaces a steer failure from the parent shell too", async () => {
    const target = settledRecord();
    mocks.matchAgents.mockReturnValue([target]);
    mocks.steer.mockResolvedValueOnce(false);
    await expect(parentTell({ to: "abc123de", message: "Busy" })).rejects.toThrow(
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
    await expect(tell({ to: "abc123de", message: "Status?" })).rejects.toThrow(
      `Workflow run abc123de cannot be steered`,
    );
    expect(mocks.steer).not.toHaveBeenCalled();
  });
});

describe("parent actor id", () => {
  it("is a short id, stable for one session and distinct across sessions", () => {
    const first = getParentActorId("session-1");
    expect(first).toMatch(/^[0-9a-f]{8}$/);
    expect(getParentActorId("session-1")).toBe(first);
    const second = getParentActorId("session-2");
    expect(second).toMatch(/^[0-9a-f]{8}$/);
    expect(second).not.toBe(first);
  });
});

describe("addressing", () => {
  it("rejects a blank or missing target", async () => {
    await expect(tell({ to: "  ", message: "M" })).rejects.toThrow("to is required");
    await expect(tell({ message: "M" })).rejects.toThrow("to is required");
  });

  it("has no parent from the parent shell", async () => {
    await expect(parentTell({ to: "parent", message: "Who is up there?" })).rejects.toThrow(/no parent/i);
  });

  it("does not let a child address itself", async () => {
    mocks.matchAgents.mockReturnValue([makeAgentRecord({ id: CHILD_AGENT_ID })]);
    await expect(tell({ to: "97a7e0e6", message: "Echo?" })).rejects.toThrow("You cannot message yourself.");
  });

  it("reports an ambiguous id with the candidates", async () => {
    mocks.matchAgents.mockReturnValue([
      makeAgentRecord({ id: "abc123de-4000-400" }),
      makeAgentRecord({ id: "abc123de-5000-500" }),
    ]);
    await expect(tell({ to: "abc123de", message: "Which one?" })).rejects.toThrow(/Ambiguous agent id abc123de/);
  });

  it("reports an unknown id with the known agents", async () => {
    mocks.matchAgents.mockReturnValue([]);
    await expect(tell({ to: "zzz99999", message: "Nobody" })).rejects.toThrow(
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
