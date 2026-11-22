/**
 * messaging.ts — Actor-based communication between the parent session and subagents.
 *
 * Every session is an actor that can address the others:
 *
 *   Tell({ to, message })   fire-and-forget.
 *
 * `to` is "parent" (child sessions only) or an agent id (short or full).
 *
 * Delivery:
 *   to the parent  — the parent's pi.sendMessage (steer while it is busy,
 *                    followUp when idle; triggerTurn always).
 *   to an agent    — manager.steer, which injects a running session at its next
 *                    turn boundary (the message waits in pi's steering queue
 *                    until the current turn ends), queues for a not-yet-created
 *                    one, and continues a settled one.
 *
 * The delivered text carries the sender's actor id — an agent sender's own
 * short id, or the parent session's actor id for parent-sent messages — so
 * the target always knows who told it.
 */

import type { AgentToolResult, AgentToolUpdateCallback, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AgentRecord } from "../types.ts";
import { SHORT_ID_LENGTH } from "../types.ts";
import { getManager, getStore } from "../shell.ts";
import { formatKnownAgents, shortId } from "./tool-execution.ts";
import { formatAgentMessage } from "./message-provenance.ts";
import { sendParentMessage } from "./parent-message.ts";
import { getParentActorId } from "./actor-id.ts";
import type { SubagentAgentManager, SubagentParentContext } from "./subagent-context.ts";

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

/** The sender's actor id: an agent sender's own short id, the parent session's otherwise. */
function senderActorId(ctx: ExtensionContext, parent: SubagentParentContext | undefined): string {
  return parent?.agentId
    ? parent.agentId.slice(0, SHORT_ID_LENGTH)
    : getParentActorId(ctx.sessionManager.getSessionId());
}

export async function executeTellTool(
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
  const actorId = senderActorId(ctx, parent);

  if (target.kind === "parent") {
    // sendParentMessage stamps the provenance header; the actor id rides in
    // the text so the parent always sees who told it.
    const text = `[Tell from ${actorId}]: ${message}`;
    // A message to the parent needs a free parent to read it: a foreground
    // child's parent is parked in the Agent tool, so promote first.
    target.parent.onBackgroundPromotion?.();
    await sendParentMessage(target.parent, ctx, text);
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
  // Provenance header naming the sender by actor id, so a steered message
  // cannot pass for the user's own input.
  const text = formatAgentMessage(parent ? `agent "${actorId}"` : `the parent agent "${actorId}"`, message);
  const delivered = await target.manager.steer(record.id, text);
  if (!delivered) {
    throw new Error(
      `Failed to send message to agent ${shortId(record)}: it may still be settling or its concurrency slot is full. Try again.`,
    );
  }
  return { content: [{ type: "text", text: wasRunning ? "Sent (steered)" : "Sent (continued)" }], details: undefined };
}
