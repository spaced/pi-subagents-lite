/**
 * actor-id.ts — The parent session's actor id.
 *
 * Every session is an actor. Subagents carry the agent id the manager mints
 * for them; the parent session mints one here, in the same short form the
 * tools print and Tell messages carry. The id is memoized on a Symbol.for
 * global keyed by session id, so it survives Pi's per-cwd fresh module loads
 * and extension reloads: one session keeps one actor id for its lifetime.
 */

import { randomUUID } from "node:crypto";
import { SHORT_ID_LENGTH } from "../types.ts";

const registryKey = Symbol.for("pi-subagents-lite:parent-actor-ids");

/** The parent session's actor id: a short id, stable for the session's lifetime. */
export function getParentActorId(sessionId: string): string {
  const globalState = globalThis as unknown as Record<symbol, unknown>;
  let registry = globalState[registryKey];
  if (!(registry instanceof Map)) {
    registry = new Map<string, string>();
    globalState[registryKey] = registry;
  }
  const ids = registry as Map<string, string>;
  let id = ids.get(sessionId);
  if (!id) {
    id = randomUUID().slice(0, SHORT_ID_LENGTH);
    ids.set(sessionId, id);
  }
  return id;
}
