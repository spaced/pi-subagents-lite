/**
 * messaging.ts — Actor-based communication between the parent session and subagents.
 *
 * Every session is an actor that can address the others:
 *
 *   Ask({ to, question })   blocking — the target's model answers with Reply;
 *                           the answer arrives as this tool's result.
 *   Send({ to, message })   fire-and-forget.
 *   Reply({ request_id, answer }) — answers a pending Ask addressed to this
 *                           session.
 *
 * `to` is "parent" (child sessions only) or an agent id (short or full).
 *
 * Delivery:
 *   to the parent  — the parent's pi.sendMessage (steer while it is busy,
 *                    followUp when idle; triggerTurn always).
 *   to an agent    — manager.steer, which injects a running session at its next
 *                    turn boundary, queues for a not-yet-created one, and
 *                    continues a settled one.
 *
 * The ask rendezvous is a promise map on a Symbol.for global (same pattern as
 * the subagent parent context): Pi re-imports this module with fresh state per
 * cwd, and a module-local map would leak asks into void.
 */

import { randomUUID } from "node:crypto";
import type { AgentToolResult, AgentToolUpdateCallback, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AgentRecord } from "../types.ts";
import { getManager, getStore } from "../shell.ts";
import { formatKnownAgents, shortId } from "./tool-execution.ts";
import { sendParentMessage } from "./parent-message.ts";
import type { SubagentAgentManager, SubagentParentContext } from "./subagent-context.ts";

export interface SubagentAskDetails extends Record<string, unknown> {
  requestId?: string;
  sender?: string;
}

interface PendingAsk {
  sender: string;
  targetSessionId: string;
  resolve: (answer: string) => void;
  timer: ReturnType<typeof setTimeout>;
}

const registryKey = Symbol.for("pi-subagents-lite:pending-asks");

function getRegistry(): Map<string, PendingAsk> {
  const globalState = globalThis as unknown as Record<symbol, unknown>;
  const existing = globalState[registryKey];
  if (existing instanceof Map) return existing;
  const created = new Map<string, PendingAsk>();
  globalState[registryKey] = created;
  return created;
}

/**
 * Under the 45-minute watchdog default so a never-answered ask fails with a
 * clean tool error before the watchdog kills the tool call.
 */
export const ASK_TIMEOUT_MS = 30 * 60 * 1000;

/** Plain-text ask for an agent session (steered into its transcript) and the parent's subagent-ask message. */
export function formatActorAsk(sender: string, question: string, requestId: string): string {
  return `[Ask from "${sender}"]\n\n${question}\n\nRequest ID: ${requestId} — answer with the Reply tool.`;
}

/** The sender's display label: session name, falling back to the session id. */
function senderLabel(ctx: ExtensionContext): string {
  return ctx.sessionManager.getSessionName() ?? ctx.sessionManager.getSessionId();
}

function agentLabel(record: AgentRecord): string {
  return record.execution.session?.sessionManager?.getSessionName() ?? shortId(record);
}

type Target =
  | { kind: "parent"; parent: SubagentParentContext }
  | { kind: "agent"; record: AgentRecord; manager: SubagentAgentManager };

function resolveTarget(to: string | undefined, parent: SubagentParentContext | undefined): Target {
  const address = to?.trim() ?? "";
  if (!address) throw new Error("to is required");

  if (address === "parent") {
    if (!parent) throw new Error('This session has no parent; address a subagent by id instead of "parent".');
    return { kind: "parent", parent };
  }

  const manager = parent?.manager ?? getManager();
  if (!manager) throw new Error("Agent manager is unavailable");
  const matches = manager.matchAgents(address);
  if (matches.length === 1) {
    // A child may not address itself: its own messages would steer itself.
    if (parent?.agentId && matches[0].id === parent.agentId) throw new Error("You cannot message yourself.");
    return { kind: "agent", record: matches[0], manager };
  }
  if (matches.length > 1) {
    throw new Error(
      `Ambiguous agent id ${address}. Matching agents: ${matches.map((m) => m.id).join(", ")}. Use a longer id.`,
    );
  }
  throw new Error(
    `Agent ${address} not found. Known agents: ${formatKnownAgents(manager, getStore().agent.agentStatusLimit)}`,
  );
}

/**
 * Register a pending ask. `settled` resolves with the answer on reply and
 * `undefined` on timeout or abort; `cleanup` drops the registry entry.
 */
function registerAsk(
  sender: string,
  targetSessionId: string,
  signal: AbortSignal | undefined,
): { id: string; settled: Promise<string | undefined>; cleanup: () => void } {
  const id = randomUUID();
  let timer: ReturnType<typeof setTimeout>;
  let onAbort: (() => void) | undefined;
  const settled = new Promise<string | undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), ASK_TIMEOUT_MS);
    getRegistry().set(id, {
      sender,
      targetSessionId,
      resolve: (answer) => resolve(answer),
      timer,
    });
    onAbort = () => resolve(undefined);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
  const cleanup = () => {
    const pending = getRegistry().get(id);
    if (pending) {
      clearTimeout(pending.timer);
      getRegistry().delete(id);
    }
    if (onAbort) signal?.removeEventListener("abort", onAbort);
  };
  return { id, settled, cleanup };
}

export async function executeAskTool(
  _toolCallId: string,
  params: Record<string, unknown>,
  signal: AbortSignal | undefined,
  _onUpdate: AgentToolUpdateCallback | undefined,
  ctx: ExtensionContext,
  parent?: SubagentParentContext,
): Promise<AgentToolResult<undefined>> {
  const question = (params.question as string | undefined)?.trim() ?? "";
  if (!question) throw new Error("question is required");
  const target = resolveTarget(params.to as string, parent);
  if (target.kind !== "parent" && target.record.workflow) {
    // US-29: a remote run has no session and no steer API, so an ask could never be answered.
    throw new Error(
      `Workflow run ${shortId(target.record)} cannot be asked: a workflow run has no session to receive a question.`,
    );
  }
  if (target.kind === "parent") {
    // A blocking ask needs a free parent: a foreground child's parent is parked
    // in the Agent tool and can never call Reply, so promote first.
    target.parent.onBackgroundPromotion?.();
  }
  const sender = senderLabel(ctx);
  const targetLabel = target.kind === "parent" ? "parent" : agentLabel(target.record);
  const targetSessionId =
    target.kind === "parent"
      ? target.parent.ctx.sessionManager.getSessionId()
      : (target.record.execution.session?.sessionId ?? "");

  // A run that is already aborted must not deliver an ask no one will await.
  if (signal?.aborted) throw timeoutOrAbortError(signal);
  const { id, settled, cleanup } = registerAsk(sender, targetSessionId, signal);
  try {
    if (target.kind === "parent") {
      // Synchronous per the ExtensionAPI contract; a throw (e.g. parent
      // disposed) lands in this try and becomes this tool's error.
      target.parent.pi.sendMessage(
        {
          customType: "subagent-ask",
          content: formatActorAsk(sender, question, id),
          details: { requestId: id, sender } satisfies SubagentAskDetails,
          display: true,
        },
        { deliverAs: target.parent.ctx.isIdle() ? "followUp" : "steer", triggerTurn: true },
      );
    } else {
      const delivered = await target.manager.steer(target.record.id, formatActorAsk(sender, question, id));
      if (!delivered) {
        throw new Error(
          `Failed to deliver ask to agent ${shortId(target.record)}: it may still be settling or its concurrency slot is full.`,
        );
      }
    }
    const answer = await settled;
    if (answer === undefined) throw timeoutOrAbortError(signal);
    return { content: [{ type: "text", text: `Reply from ${targetLabel}: ${answer}` }], details: undefined };
  } finally {
    cleanup();
  }
}

function timeoutOrAbortError(signal: AbortSignal | undefined): Error {
  if (signal?.aborted) return new Error("Ask cancelled: the run was aborted before the target answered.");
  return new Error(`The target did not answer within ${Math.round(ASK_TIMEOUT_MS / 60000)} minutes.`);
}

export async function executeReplyTool(
  _toolCallId: string,
  params: Record<string, unknown>,
  ctx: ExtensionContext,
): Promise<AgentToolResult<undefined>> {
  const requestId = (params.request_id as string | undefined)?.trim() ?? "";
  const answer = (params.answer as string | undefined)?.trim() ?? "";
  if (!requestId) throw new Error("request_id is required");
  if (!answer) throw new Error("answer is required");

  const registry = getRegistry();
  const pending = registry.get(requestId);
  if (!pending) {
    const pendingIds = [...registry.keys()].slice(0, 5).join(", ") || "none";
    throw new Error(`No pending ask with request_id "${requestId}". Pending: ${pendingIds}`);
  }
  // Only the session the ask was addressed to may answer it.
  if (pending.targetSessionId && pending.targetSessionId !== ctx.sessionManager.getSessionId()) {
    throw new Error(`Ask ${requestId} is addressed to another session; only that session can reply.`);
  }
  clearTimeout(pending.timer);
  registry.delete(requestId);
  pending.resolve(answer);
  return { content: [{ type: "text", text: `Reply delivered to ${pending.sender}` }], details: undefined };
}

export async function executeSendTool(
  _toolCallId: string,
  params: Record<string, unknown>,
  _signal: AbortSignal | undefined,
  _onUpdate: AgentToolUpdateCallback | undefined,
  ctx: ExtensionContext,
  parent?: SubagentParentContext,
): Promise<AgentToolResult<undefined>> {
  const message = (params.message as string | undefined)?.trim() ?? "";
  if (!message) throw new Error("message is required");
  const target = resolveTarget(params.to as string, parent);

  if (target.kind === "parent") {
    target.parent.onBackgroundPromotion?.();
    await sendParentMessage(target.parent, ctx, message);
    return {
      content: [{ type: "text", text: "Submitted to parent; delivery is not acknowledged" }],
      details: undefined,
    };
  }

  const record = target.record;
  if (record.workflow) {
    // US-29: a remote run has no session and no steer API, so nothing is queued and nothing is confirmed.
    throw new Error(
      `Workflow run ${shortId(record)} cannot be steered: a workflow run has no session to receive a message.`,
    );
  }
  const wasRunning = record.lifecycle.status === "running";
  if (!wasRunning && !record.execution.session) {
    return {
      content: [
        {
          type: "text",
          text: `Agent ${shortId(record)} is ${record.lifecycle.status} with no live session. Message not sent.`,
        },
      ],
      details: undefined,
    };
  }
  const sender = senderLabel(ctx);
  const delivered = await target.manager.steer(record.id, `[Message from "${sender}"]: ${message}`);
  if (!delivered) {
    throw new Error(
      `Failed to send message to agent ${shortId(record)}: it may still be settling or its concurrency slot is full. Try again.`,
    );
  }
  return { content: [{ type: "text", text: wasRunning ? "Sent (steered)" : "Sent (continued)" }], details: undefined };
}
