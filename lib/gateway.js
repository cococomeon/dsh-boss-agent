// src/gateway.ts
import { realpath } from "node:fs/promises";
import { resolve as resolvePath } from "node:path";
var HISTORY_PAGE_LIMIT = 8;
function sessionAddress(sessionId) {
  return { kind: "session", sessionId };
}
function wireArgs(namespace, method, request) {
  if (namespace === "workspace" && method === "follow") return {};
  return { request };
}
function assistantText(data) {
  const message = data?.message;
  const content = message?.content;
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const block of content) {
    const entry = block;
    if (entry?.type === "text" && typeof entry.text === "string") parts.push(entry.text);
  }
  return parts.join("\n");
}
async function firstFrame(source) {
  const iterator = source[Symbol.asyncIterator]();
  try {
    const next = await iterator.next();
    return next.done === true ? void 0 : next.value;
  } finally {
    if (typeof iterator.return === "function") await iterator.return(void 0);
  }
}
async function canonicalPath(path) {
  try {
    return await realpath(path);
  } catch {
    return resolvePath(path);
  }
}
var BossGateway = class {
  constructor(gateway, peer) {
    this.gateway = gateway;
    this.peer = peer;
  }
  gateway;
  peer;
  /** Invoke one unary Remote method. */
  invoke(namespace, method, request, signal) {
    return this.gateway.invoke({
      namespace,
      method,
      args: wireArgs(namespace, method, request),
      ...signal === void 0 ? {} : { signal },
      ...this.peer === void 0 ? {} : { peer: this.peer }
    });
  }
  /** Open one streamed Remote method. */
  async stream(namespace, method, request) {
    if (this.gateway.stream === void 0) throw new Error("gateway stream is unavailable");
    return this.gateway.stream({
      namespace,
      method,
      args: wireArgs(namespace, method, request),
      ...this.peer === void 0 ? {} : { peer: this.peer }
    });
  }
  /**
   * Read every Workspace the registry currently holds.
   *
   * `workspace/follow` is the read the GUI itself uses; its opening frame is the
   * complete baseline, so the read is a snapshot — nothing is created, renamed
   * or attached.
   * @returns the registered Workspaces in registry order.
   */
  async listWorkspaces() {
    const frame = await firstFrame(await this.stream("workspace", "follow", {}));
    if (frame === void 0 || frame.type !== "baseline" || !Array.isArray(frame.value?.items)) {
      throw new Error("workspace/follow returned no baseline frame");
    }
    return [...frame.value.items];
  }
  /**
   * Reverse-resolve one directory path to its registered Workspace id.
   * @param path - absolute workspace directory.
   * @returns the Workspace id, or undefined when this directory is not registered.
   */
  async resolveWorkspaceId(path) {
    const target = await canonicalPath(path);
    for (const workspace of await this.listWorkspaces()) {
      if (typeof workspace?.workspaceId !== "string" || typeof workspace.path !== "string") continue;
      if (await canonicalPath(workspace.path) === target) return workspace.workspaceId;
    }
    return void 0;
  }
  /**
   * Create one ordinary session, either inside a registered Workspace or at a
   * bare directory. The Workspace form is what registers the Session into that
   * Workspace (and therefore into the GUI's workspace list).
   * @param input - exactly one of `workspaceId` (preferred) or `cwd`.
   * @returns the created session id.
   */
  async createSession(input) {
    if (input.workspaceId === void 0 === (input.cwd === void 0)) {
      throw new Error("session/create takes exactly one of workspaceId or cwd");
    }
    const created = await this.invoke("session", "create", {
      ...input.workspaceId === void 0 ? {} : { workspaceId: input.workspaceId },
      ...input.cwd === void 0 ? {} : { cwd: input.cwd },
      // The preset is what decides the child's TOOL SURFACE, so pinning it here
      // is the only place a dispatch can keep the child from seeing boss_*.
      ...input.agentPreset === void 0 ? {} : { agentPreset: input.agentPreset }
    });
    if (typeof created?.sessionId !== "string" || created.sessionId === "") {
      throw new Error("session/create returned no sessionId");
    }
    return created.sessionId;
  }
  /** Rename one session (the GUI-visible title). */
  async renameSession(sessionId, title) {
    await this.invoke("session", "rename", { sessionId, title });
  }
  /** Pin the session's model route; a refusal is reported to the caller, never swallowed silently. */
  async selectModel(sessionId, route) {
    await this.invoke("session", "selectModel", { sessionId, provider: route.provider, model: route.model });
  }
  /** Queue one self-contained prompt into an existing session. */
  async prompt(sessionId, text) {
    await this.invoke("session", "prompt", {
      sessionId,
      requestId: "boss-agent-" + crypto.randomUUID(),
      mode: "queue",
      content: [{ type: "text", text }]
    });
  }
  /**
   * Read the newest events of one session, oldest first.
   * @param sessionId - the session to read.
   * @returns the events collected from the follow opening frame plus up to
   *   {@link HISTORY_PAGE_LIMIT} backwards pages.
   */
  async recentEvents(sessionId) {
    const address = sessionAddress(sessionId);
    const opening = await firstFrame(await this.stream("session", "follow", { address, maxMessages: 1 }));
    if (opening === void 0 || opening.type !== "snapshot" || typeof opening.cursor !== "number") {
      throw new Error("session/follow returned no opening snapshot");
    }
    const events = [];
    for (const record of opening.records ?? []) if (record.event !== void 0) events.push(record.event);
    let beforeSeq;
    let hasMore = opening.hasMore === true;
    for (let page = 0; page < HISTORY_PAGE_LIMIT && hasMore; page += 1) {
      const history = await this.invoke("session", "page", {
        address,
        throughSeq: opening.cursor,
        maxMessages: 100,
        ...beforeSeq === void 0 ? {} : { beforeSeq }
      });
      const pageEvents = (history?.records ?? []).flatMap((record) => record.event === void 0 ? [] : [record.event]);
      events.unshift(...pageEvents);
      const oldest = pageEvents.reduce(
        (value, event) => value === void 0 ? event.seq : Math.min(value, event.seq),
        void 0
      );
      if (history?.hasMore !== true || oldest === void 0 || oldest === beforeSeq) break;
      beforeSeq = oldest;
    }
    return events.sort((a, b) => a.seq - b.seq);
  }
  /**
   * Cancel one session's ACTIVE turn.
   *
   * `session/cancel` is the controller's own "stop the running turn, keep the
   * inbox" call (dsh-api-session-controller descriptor, sourceLocation
   * packages/api/session-controller/src/index.ts:514). It stops work; it does not
   * delete or archive the session, and it is what boss_close means by "interrupt".
   * @param sessionId - the session whose active turn should stop.
   * @returns whether the controller accepted the cancellation.
   */
  async cancelTurn(sessionId) {
    const value = await this.invoke("session", "cancel", { sessionId });
    return value?.accepted === true;
  }
  /**
   * Archive one session, optionally stopping its running work first.
   *
   * `workspace/archiveSession` with `stopActivity` is the only call in this
   * deployment that hides a session from the workspace surfaces AND requests a
   * stop of its turn, descendants, jobs and schedules. Without an explicit
   * `stopActivity` it refuses while the session is active.
   * @param sessionId - the session to archive.
   * @param stopActivity - request the stop instead of being refused as active.
   * @returns the complete archive set the registry now holds.
   */
  async archiveSession(sessionId, stopActivity) {
    const value = await this.invoke("workspace", "archiveSession", { sessionId, stopActivity });
    return Array.isArray(value?.archivedSessionIds) ? value.archivedSessionIds.filter((item) => typeof item === "string") : [];
  }
  /** The newest assistant message text of one session, or an empty string. */
  async lastAssistantText(sessionId) {
    const events = await this.recentEvents(sessionId);
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index];
      if (event.type !== "assistant/message") continue;
      const text = assistantText(event.data);
      if (text.trim() !== "") return text;
    }
    return "";
  }
};
function lastTurnEnd(events) {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event.type === "turn/end") return event.time;
    if (event.type === "turn/start") return void 0;
  }
  return void 0;
}
function turnClosed(events) {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const type = events[index].type;
    if (type === "turn/end") return true;
    if (type === "turn/start") return false;
  }
  return false;
}
export {
  BossGateway,
  canonicalPath,
  lastTurnEnd,
  sessionAddress,
  turnClosed
};
