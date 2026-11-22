import { Type, type TSchema } from "typebox";
import type {
  AgentToolUpdateCallback,
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { getVisibleAgentInfos } from "./agents/agent-types.ts";
import { formatSelectorDescription, AGENT_SELECTOR_HEADER } from "./selector-descriptions.ts";
import { executeAgentTool, executeStopAgentTool } from "./agents/tool-execution.ts";
import { executeAgentStatusTool } from "./agents/agent-status.ts";
import { type SubagentMessageDetails } from "./agents/parent-message.ts";
import { executeAskTool, executeReplyTool, executeSendTool, type SubagentAskDetails } from "./agents/messaging.ts";
import {
  renderAgentToolCall,
  renderAgentToolResult,
  renderStatusLine,
  renderSubagentMessage,
  renderSubagentAsk,
  registerAgentInvalidation,
} from "./ui/renderer.ts";
import { renderSubagentResultToggleable } from "./ui/subagent-result-toggle.ts";
import { showAgentsMainMenu } from "./ui/menu/menus.ts";
import { getStore } from "./shell.ts";
import { registerWorkflowTool } from "./workflows/workflow-tool.ts";
import type { SubagentParentContext } from "./agents/subagent-context.ts";

// Provider-side json_schema enforcement; "prefer" falls back gracefully on
// providers without strict mode (e.g. local Ollama).
const CONSTRAINED_SAMPLING = { type: "json_schema", strict: "prefer" } as const;

// --- Agent tool registration — dynamic enum for agent types ---

/**
 * Register (or re-register) the Agent tool with current agent types.
 * Call again from session_start after user/project agents load.
 */
export function registerAgentTool(pi: ExtensionAPI): void {
  const settings = getStore().agent;
  const visible = getVisibleAgentInfos();
  const useConstrained = settings.agentToolStrictMode;

  // Plain string (not anyOf) keeps the prompt concise. The listing is read at registration time —
  // re-registered at session_start, so a setting change applies to the next session. No visible
  // types get no description at all, in either mode.
  const agentType =
    visible.length > 0
      ? Type.String({
          description: formatSelectorDescription(visible, AGENT_SELECTOR_HEADER, settings.exposeDescriptions),
        })
      : Type.String();

  // Constrained sampling (strict mode) requires every property in `required`,
  // so optional fields become nullable unions instead of Type.Optional.
  const optional = <T extends TSchema>(base: T) =>
    useConstrained ? Type.Union([base, Type.Null()]) : Type.Optional(base);

  const params = Type.Object(
    {
      prompt: Type.String(),
      description: optional(Type.String()),
      agent: optional(agentType),
      run_in_background: optional(
        Type.Boolean({ description: "Request background execution; active Ask or Send tools force this on." }),
      ),
      worktree_path: optional(Type.String()),
      model: optional(Type.String({ description: "Override model as provider/modelId" })),
      thinking: optional(Type.String({ description: "off | low | medium | high" })),
    },
    useConstrained
      ? {
          additionalProperties: false,
          required: ["prompt", "description", "agent", "run_in_background", "worktree_path", "model", "thinking"],
        }
      : { additionalProperties: false },
  );

  const tool = {
    name: "Agent",
    label: "Agent",
    description: ".",
    parameters: params,
    execute: executeAgentTool,
    ...(useConstrained ? { constrainedSampling: CONSTRAINED_SAMPLING } : {}),

    renderCall: (
      args: Record<string, unknown>,
      theme: any,
      context?: { state?: Record<string, unknown>; toolCallId?: string },
    ) => renderAgentToolCall(args, theme, context),

    renderResult: (
      result: { content: Array<{ type: string; text?: string }>; details?: Record<string, unknown> },
      options: { expanded?: boolean },
      theme: any,
      context: {
        isError?: boolean;
        invalidate?: () => void;
        state?: Record<string, unknown>;
        executionStarted?: boolean;
        args?: Record<string, unknown>;
      },
    ) => {
      const isError = context?.isError ?? false;
      const store = getStore();
      const agentId = result.details?.agentId as string | undefined;
      // Register invalidate callback so onComplete can trigger a re-render
      if (agentId && context?.invalidate) {
        registerAgentInvalidation(agentId, context.invalidate);
        // Store agentId and background flag in context state so call renderer can access it on re-render
        if (context.state) {
          context.state.agentId = agentId;
          context.state.isBackground = true;
        }
      }
      return renderAgentToolResult(
        { ...result, isError },
        options,
        theme,
        store.agent.showCost,
        store.agent.modelDisplayStyle,
        context,
      );
    },
  };
  pi.registerTool(tool);
}

// --- Tool/Command/Message registration ---

export function registerTools(pi: ExtensionAPI): void {
  registerAgentTool(pi);
  registerWorkflowTool(pi);

  const stopAgentTool = {
    name: "StopAgent",
    label: "StopAgent",
    description: ".",
    parameters: Type.Object({ agent_id: Type.String() }, { additionalProperties: false }),
    execute: executeStopAgentTool,
    constrainedSampling: CONSTRAINED_SAMPLING,
    renderResult: renderStatusLine,
  };
  pi.registerTool(stopAgentTool);

  registerCommunicationTools(pi);
  registerCommandsAndMessages(pi);
}

/**
 * Register the actor-based communication tools (Ask, Reply, Send) plus
 * AgentStatus. Child sessions pass their SubagentParentContext, which adds
 * the "parent" address; the parent shell gets no parent context.
 */
export function registerCommunicationTools(pi: ExtensionAPI, parent?: SubagentParentContext): void {
  const toParam = Type.String({
    description: parent
      ? 'The target actor: "parent" or a subagent id from AgentStatus.'
      : "The target subagent id from AgentStatus.",
  });

  const executeAsk = (
    toolCallId: string,
    params: Record<string, unknown>,
    signal: AbortSignal | undefined,
    onUpdate: AgentToolUpdateCallback | undefined,
    ctx: ExtensionContext,
  ) => executeAskTool(toolCallId, params, signal, onUpdate, ctx, parent);

  const executeSend = (
    toolCallId: string,
    params: Record<string, unknown>,
    signal: AbortSignal | undefined,
    onUpdate: AgentToolUpdateCallback | undefined,
    ctx: ExtensionContext,
  ) => executeSendTool(toolCallId, params, signal, onUpdate, ctx, parent);

  const askTool = {
    name: "Ask",
    label: "Ask",
    description: parent
      ? "Ask the parent or a sibling subagent a question and block until it answers with the Reply tool; the answer arrives as this tool's result. Use only when blocked on a decision, approval, or clarification only the target can provide. For non-blocking updates use Send; finish and return your result instead of asking about completion."
      : "Ask a subagent a question and block until it answers with the Reply tool; the answer arrives as this tool's result. Use only when blocked on a decision only that subagent can provide. For non-blocking input use Send.",
    parameters: Type.Object(
      {
        to: toParam,
        question: Type.String({ description: "The question or decision request for the target" }),
      },
      { additionalProperties: false },
    ),
    execute: executeAsk,
    constrainedSampling: CONSTRAINED_SAMPLING,
    renderResult: renderStatusLine,
  };
  pi.registerTool(askTool);

  const executeReply = (
    toolCallId: string,
    params: Record<string, unknown>,
    _signal: AbortSignal | undefined,
    _onUpdate: AgentToolUpdateCallback | undefined,
    ctx: ExtensionContext,
  ) => executeReplyTool(toolCallId, params, ctx);

  const replyTool = {
    name: "Reply",
    label: "Reply",
    description: "Answer a pending Ask addressed to this session. Use the request_id shown in the ask message.",
    parameters: Type.Object(
      {
        request_id: Type.String({ description: "Request ID shown in the ask message" }),
        answer: Type.String({ description: "The answer the asker should act on" }),
      },
      { additionalProperties: false },
    ),
    execute: executeReply,
    constrainedSampling: CONSTRAINED_SAMPLING,
    renderResult: renderStatusLine,
  };
  pi.registerTool(replyTool);

  const sendTool = {
    name: "Send",
    label: "Send",
    description: parent
      ? 'Send a non-blocking message to the parent (to: "parent") or a sibling subagent (by id from AgentStatus); the target picks it up at its next turn boundary. Send only actionable updates: context the target needs, corrections, or new instructions. Do not send routine progress, successful test results, or completion summaries — your final result is delivered to the parent automatically.'
      : "Send a non-blocking message to a subagent by its id from AgentStatus; a running target picks it up at its next turn boundary, a settled one with a live session is continued. Send only actionable input: new instructions, corrections, or context.",
    parameters: Type.Object(
      {
        to: toParam,
        message: Type.String({ description: "The message for the target" }),
      },
      { additionalProperties: false },
    ),
    execute: executeSend,
    constrainedSampling: CONSTRAINED_SAMPLING,
    renderResult: renderStatusLine,
  };
  pi.registerTool(sendTool);

  const executeStatus: typeof executeAgentStatusTool = (toolCallId, params, signal, onUpdate, ctx) => {
    return executeAgentStatusTool(
      toolCallId,
      params,
      signal,
      onUpdate,
      ctx,
      !parent,
      parent?.manager,
      parent?.agentStatusLimit,
    );
  };
  const agentStatusTool = {
    name: "AgentStatus",
    label: "AgentStatus",
    description: ".",
    parameters: Type.Object({}, { additionalProperties: false }),
    execute: executeStatus,
  };
  pi.registerTool(agentStatusTool);
}

function registerCommandsAndMessages(pi: ExtensionAPI): void {
  pi.registerMessageRenderer<SubagentMessageDetails>("subagent-message", (message, _options, theme) => {
    const store = getStore();
    return renderSubagentMessage(message, theme, store.agent.modelDisplayStyle, store.agent.showCost);
  });

  pi.registerMessageRenderer<SubagentAskDetails>("subagent-ask", (message, _options, theme) =>
    renderSubagentAsk(message, _options, theme),
  );

  // Message renderer — subagent-result (background agent completion)
  pi.registerMessageRenderer("subagent-result", (message, options, theme) => {
    const store = getStore();
    return renderSubagentResultToggleable(
      message as { content?: string; details?: Record<string, unknown> },
      options as { expanded?: boolean },
      theme,
      store.agent.showCost,
      store.agent.modelDisplayStyle,
      !store.agent.showCompletionCards,
    );
  });

  pi.registerCommand("agents", {
    description: "Manage subagents: agent briefing, model settings, concurrency, running agents, agent types",
    handler: async (_args: string, ctx: ExtensionCommandContext) => {
      // ctx.scopedModels added in pi 0.83.0 — session-scoped model list from --models / enabledModels.
      // Empty array means no scoping (all models usable). Undefined on pi < 0.83.
      const scoped = (ctx as any).scopedModels as
        | ReadonlyArray<{ model: { provider: string; id: string } }>
        | undefined;
      const modelOptions = scoped?.length
        ? scoped.map((s) => `${s.model.provider}/${s.model.id}`)
        : ctx.modelRegistry.getAvailable().map((m) => `${m.provider}/${m.id}`);
      await showAgentsMainMenu(ctx, modelOptions);
    },
  });
}
