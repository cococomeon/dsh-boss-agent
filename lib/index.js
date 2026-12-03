// src/index.ts
import { join as join5 } from "node:path";

// src/config.ts
var DEFAULT_STALL_MINUTES = 15;
function plain(value) {
  if (value === void 0 || value === null) return void 0;
  if (typeof value === "object" && "value" in value) {
    const keys = Object.keys(value);
    if (keys.length === 1) return value.value;
  }
  return value;
}
function readRoute(value) {
  const route = plain(value);
  if (route === void 0 || typeof route !== "object") return void 0;
  const provider = typeof route.provider === "string" ? route.provider.trim() : "";
  const model = typeof route.model === "string" ? route.model.trim() : "";
  return provider !== "" && model !== "" ? { provider, model } : void 0;
}
function readProduct(config, product) {
  const products = plain(config?.products);
  if (products === void 0 || typeof products !== "object") return void 0;
  const entry = plain(products[product]);
  if (entry === void 0 || typeof entry !== "object") return void 0;
  return {
    ...Array.isArray(entry.workspaces) ? { workspaces: entry.workspaces.filter((item) => typeof item === "string" && item.trim() !== "") } : {},
    ...readRoute(entry.model) === void 0 ? {} : { model: readRoute(entry.model) }
  };
}
function readStallMinutes(config) {
  const raw = plain(config?.stallMinutes);
  const value = typeof raw === "number" ? raw : Number(raw);
  return Number.isFinite(value) && value > 0 ? value : DEFAULT_STALL_MINUTES;
}
function readBossModel(config) {
  return readRoute(config?.bossModel);
}
var DEFAULT_POLL_SECONDS = 30;
function readPollSeconds(config) {
  const raw = plain(config?.pollSeconds);
  if (raw === void 0 || raw === null) return DEFAULT_POLL_SECONDS;
  const value = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(value) || value < 0) return DEFAULT_POLL_SECONDS;
  return value;
}
function readFallback(config) {
  const raw = plain(config?.fallback);
  const value = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  return value === "board" ? "board" : "none";
}
var DEFAULT_WAITING_MINUTES = 30;
function readWaitingMinutes(config) {
  const raw = plain(config?.waitingMinutes);
  const value = typeof raw === "number" ? raw : Number(raw);
  return Number.isFinite(value) && value > 0 ? value : DEFAULT_WAITING_MINUTES;
}
function readSwitch(config, key) {
  const raw = plain(config?.[key]);
  if (raw === void 0 || raw === null) return true;
  if (typeof raw === "boolean") return raw;
  if (typeof raw === "number") return raw !== 0;
  if (typeof raw === "string") return raw.trim().toLowerCase() !== "false" && raw.trim() !== "0";
  return true;
}

// src/ledger.ts
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
function defaultLedgerPath(home = homedir()) {
  const override = process.env.DSH_BOSS_AGENT_HOME;
  if (override !== void 0 && override !== "") return join(override, "ledger.json");
  return join(home, ".dsh", "boss-agent", "ledger.json");
}
function defaultAuditDir(home = homedir()) {
  const override = process.env.DSH_BOSS_AGENT_HOME;
  if (override !== void 0 && override !== "") return override;
  return join(home, ".dsh", "boss-agent");
}
function emptyLedger() {
  return { version: 1, tasks: {}, subtasks: {} };
}
var queue = Promise.resolve();
function serialized(operation) {
  const run2 = queue.then(operation, operation);
  queue = run2.catch(() => void 0);
  return run2;
}
async function readLedger(path = defaultLedgerPath()) {
  try {
    const text = await readFile(path, "utf8");
    const parsed = JSON.parse(text);
    if (parsed === null || typeof parsed !== "object") return emptyLedger();
    return {
      version: 1,
      // Copied verbatim: M0 left `tasks` empty and never validated it, so an old
      // document still loads and a partially shaped entry is the caller's problem,
      // not a reason to refuse the whole ledger.
      tasks: typeof parsed.tasks === "object" && parsed.tasks !== null ? parsed.tasks : {},
      subtasks: typeof parsed.subtasks === "object" && parsed.subtasks !== null ? parsed.subtasks : {}
    };
  } catch {
    return emptyLedger();
  }
}
async function writeLedger(path, ledger) {
  await mkdir(dirname(path), { recursive: true });
  const temp = path + ".tmp-" + process.pid + "-" + Math.random().toString(36).slice(2);
  await writeFile(temp, JSON.stringify(ledger, null, 2) + "\n", "utf8");
  await rename(temp, path);
}
async function updateLedger(path, mutate) {
  return serialized(async () => {
    const ledger = await readLedger(path);
    const result = await mutate(ledger);
    await writeLedger(path, ledger);
    return result;
  });
}
function readLedgerSerialized(path = defaultLedgerPath()) {
  return serialized(() => readLedger(path));
}
async function writeAuditFile(path, value) {
  await mkdir(dirname(path), { recursive: true });
  const temp = path + ".tmp-" + process.pid + "-" + Math.random().toString(36).slice(2);
  await writeFile(temp, JSON.stringify(value, null, 2) + "\n", "utf8");
  await rename(temp, path);
}
async function readAuditFile(path) {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch {
    return void 0;
  }
}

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

// src/board.ts
var TAG_LIMIT = 32;
var BOSS_TAG = "boss";
function parentTag(parentCardId) {
  return "boss-parent:" + parentCardId.slice(0, 8);
}
function cardTitle(text) {
  const flat = text.replace(/\s+/gu, " ").trim();
  return flat.length <= 120 ? flat : flat.slice(0, 117) + "...";
}
function boardValue(value) {
  const record = value ?? {};
  const task = record.task;
  const id = typeof task?.id === "string" ? task.id : void 0;
  return {
    ok: record.ok === true,
    ...id === void 0 ? {} : { cardId: id },
    ...typeof record.code === "string" ? { code: record.code } : {},
    ...typeof record.message === "string" ? { message: record.message } : {},
    ...task === void 0 ? {} : { task }
  };
}
var BoardBridge = class {
  constructor(resolveRegistry) {
    this.resolveRegistry = resolveRegistry;
  }
  resolveRegistry;
  /** One board tool, or undefined when the board is not loaded here. */
  tool(name2) {
    try {
      const registry = this.resolveRegistry();
      if (registry === void 0 || typeof registry.get !== "function") return void 0;
      const definition = registry.get(name2);
      return definition !== void 0 && typeof definition.execute === "function" ? definition : void 0;
    } catch {
      return void 0;
    }
  }
  /** Whether the board is reachable in this deployment. */
  available() {
    return this.tool("task_board_create") !== void 0;
  }
  /**
   * Create one card.
   * @param exec - the tool-run context of the calling boss tool, forwarded so the
   *   board records the same initiator it would record for a direct call.
   * @param input - the card fields.
   * @returns the card id, or a warning explaining why no card exists.
   */
  async createCard(exec, input) {
    const tool = this.tool("task_board_create");
    if (tool === void 0) {
      return { ok: false, warning: "board-unavailable: the task_board_* tools are not registered in this deployment, so no card was created for this subtask." };
    }
    const args = { title: cardTitle(input.title) };
    if (input.description !== void 0 && input.description !== "") args.description = input.description;
    if (input.prompt !== void 0 && input.prompt !== "") args.prompt = input.prompt;
    if (input.workspaceId !== void 0 && input.workspaceId !== "") args.workspaceId = input.workspaceId;
    if (input.model !== void 0 && input.model !== "") args.model = input.model;
    if (input.mode !== void 0 && input.mode !== "") args.mode = input.mode;
    if (input.parentId !== void 0 && input.parentId !== "") args.parentId = input.parentId;
    if (input.tags !== void 0 && input.tags.length > 0) {
      args.tags = input.tags.map((tag) => ({ name: tag.name.slice(0, TAG_LIMIT), ...tag.promptPrefix === void 0 ? {} : { promptPrefix: tag.promptPrefix } }));
    }
    try {
      const value = boardValue(await tool.execute(args, exec));
      if (value.ok && value.cardId !== void 0) return { ok: true, cardId: value.cardId, detail: value.task };
      return {
        ok: false,
        warning: "board-create-refused: " + (value.code ?? "unknown") + ": " + (value.message ?? "the board refused the card"),
        detail: value
      };
    } catch (error) {
      return { ok: false, warning: "board-create-failed: " + messageOf(error) };
    }
  }
  /**
   * Settle one card through the board's external-outcome channel.
   * @param exec - the calling tool's run context.
   * @param cardId - the card to settle.
   * @param outcome - the verdict the boss agent actually reached.
   * @param summary - one-line note stored with the recorded outcome.
   * @returns whether the board now holds the terminal state.
   */
  async recordOutcome(exec, cardId, outcome, summary) {
    const tool = this.tool("task_board_manage");
    if (tool === void 0) {
      return { ok: false, warning: "board-unavailable: task_board_manage is not registered, so card " + cardId + " keeps its todo column instead of a terminal state." };
    }
    try {
      const value = boardValue(await tool.execute({
        taskId: cardId,
        action: "record-external-outcome",
        result: outcome,
        initiatedBy: "boss-agent",
        ...summary.trim() === "" ? {} : { summary: summary.trim() }
      }, exec));
      if (value.ok) return { ok: true, cardId, detail: value.task };
      return {
        ok: false,
        warning: "board-settle-refused: " + (value.code ?? "unknown") + ": " + (value.message ?? "the board refused the external outcome"),
        detail: value
      };
    } catch (error) {
      return { ok: false, warning: "board-settle-failed: " + messageOf(error) };
    }
  }
  /**
   * Execute one card through the board's OWN cascade (`task_board_run`).
   *
   * This is the fallback channel: with no usable gateway the plugin cannot create
   * a child session, so it hands the card to the board and stops being the
   * executor. The board then opens the session, and every later read comes from
   * the CARD, never from a session this plugin pretends to own.
   * @param exec - the calling tool's run context.
   * @param cardId - the card to execute.
   * @returns whether the board accepted the run, with its reason when it did not.
   */
  async runCard(exec, cardId) {
    const tool = this.tool("task_board_run");
    if (tool === void 0) {
      return { ok: false, warning: "board-unavailable: task_board_run is not registered, so the fallback channel cannot execute card " + cardId };
    }
    try {
      const value = boardValue(await tool.execute({ taskId: cardId }, exec));
      if (value.ok) return { ok: true, cardId, detail: value.task };
      return {
        ok: false,
        warning: "board-run-refused: " + (value.code ?? "unknown") + ": " + (value.message ?? "the board refused to run the card"),
        detail: value
      };
    } catch (error) {
      return { ok: false, warning: "board-run-failed: " + messageOf(error) };
    }
  }
  /**
   * Replace the MANAGED tags of one card and leave everything else alone.
   *
   * Managed means every tag starting with `boss:` — the plugin's own projection.
   * The role tags (`boss`, `boss-parent:<id8>`, and whatever a human added) are
   * preserved verbatim, and the card's COLUMN is never touched: a projection that
   * moved cards would be inventing execution, which is exactly what the board
   * integration must not do.
   * @param exec - the calling tool's run context.
   * @param cardId - the card to re-tag.
   * @param managed - the boss: tags this card should carry now.
   * @returns whether the card now carries them, with a warning when it does not.
   */
  async updateTags(exec, cardId, managed) {
    const get = this.tool("task_board_get");
    const update = this.tool("task_board_update");
    if (get === void 0 || update === void 0) {
      return { ok: false, warning: "board-unavailable: task_board_get/update are not registered, so card " + cardId + " keeps its previous projection" };
    }
    try {
      const read = await get.execute({ taskId: cardId }, exec);
      if (read?.ok === false || read?.task === void 0) return { ok: false, warning: "board-read-refused: card " + cardId + " could not be read for re-tagging" };
      const current = read.task.tags ?? [];
      const keep = current.filter((tag) => typeof tag.name === "string" && !tag.name.startsWith("boss:"));
      const next = [...keep.map((tag) => ({ name: tag.name, ...tag.promptPrefix === void 0 ? {} : { promptPrefix: tag.promptPrefix } })), ...managed.map((name2) => ({ name: name2 }))];
      const before = current.map((tag) => tag.name).sort().join("|");
      const after = next.map((tag) => tag.name).sort().join("|");
      if (before === after) return { ok: true, cardId };
      const value = boardValue(await update.execute({ taskId: cardId, tags: next }, exec));
      if (value.ok) return { ok: true, cardId, detail: value.task };
      return { ok: false, warning: "board-tag-refused: " + (value.code ?? "unknown") + ": " + (value.message ?? "the board refused the tag update"), detail: value };
    } catch (error) {
      return { ok: false, warning: "board-tag-failed: " + messageOf(error) };
    }
  }
  /** Read one card back, so a caller can prove what the board holds. */
  async readCard(exec, cardId) {
    const tool = this.tool("task_board_get");
    if (tool === void 0) return void 0;
    try {
      return await tool.execute({ taskId: cardId }, exec);
    } catch {
      return void 0;
    }
  }
};
function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}

// src/tools.ts
import { join as join4 } from "node:path";
import { defineTool } from "@deepseek-ai/dsh-tools";

// src/audit.ts
import { appendFile, mkdir as mkdir2 } from "node:fs/promises";
import { dirname as dirname2, join as join2 } from "node:path";
function auditPath(dir, now = /* @__PURE__ */ new Date()) {
  const year = String(now.getFullYear());
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return join2(dir, "audit-" + year + month + day + ".jsonl");
}
function compact(value) {
  const kept = {};
  for (const [key, item] of Object.entries(value)) {
    if (item === void 0) continue;
    kept[key] = item;
  }
  return kept;
}
async function appendAudit(dir, event, fields = {}, now = /* @__PURE__ */ new Date()) {
  const path = auditPath(dir, now);
  const entry = {
    ...compact(fields),
    ts: now.toISOString(),
    event
  };
  try {
    await mkdir2(dirname2(path), { recursive: true });
    await appendFile(path, JSON.stringify(entry) + "\n", "utf8");
    return void 0;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    console.warn("[dsh-boss-agent] audit write failed (" + reason + "); continuing without the audit line for " + event);
    return "audit-write-failed: " + reason;
  }
}

// src/questions.ts
function subtaskBySession(ledger, sessionId) {
  for (const [subtaskId, record] of Object.entries(ledger.subtasks ?? {})) {
    if (record?.sessionId === sessionId) return { subtaskId, record };
  }
  return void 0;
}
function openQuestions(record) {
  return (record.questions ?? []).filter((question) => question.state === "open");
}
function expireWaiting(ledger, waitingMinutes, now) {
  const limitMs = waitingMinutes * 6e4;
  const flipped = [];
  for (const [subtaskId, record] of Object.entries(ledger.subtasks ?? {})) {
    if (record === void 0 || record.state !== "waiting_answer") continue;
    const open = openQuestions(record);
    if (open.length === 0) {
      record.state = "running";
      flipped.push(subtaskId);
      continue;
    }
    const oldest = open.reduce((value, question) => Math.min(value, question.askedAt), Number.MAX_SAFE_INTEGER);
    if (now - oldest > limitMs) {
      record.state = "stalled";
      flipped.push(subtaskId);
    }
  }
  return flipped;
}
function questionView(subtaskId, record, question, now) {
  const waitedMs = Math.max(0, now - question.askedAt);
  return {
    questionId: question.id,
    subtaskId,
    ...record.taskKey === void 0 ? {} : { taskKey: record.taskKey },
    product: record.product,
    workspacePath: record.workspacePath,
    question: question.text,
    ...question.context === void 0 ? {} : { context: question.context },
    ...question.options === void 0 ? {} : { options: question.options },
    askedAt: question.askedAt,
    waitedMs,
    waitedMinutes: Math.round(waitedMs / 6e4 * 10) / 10,
    state: question.state,
    stateOfSubtask: record.state
  };
}
function newQuestion(input) {
  return {
    id: "q-" + crypto.randomUUID(),
    text: input.text,
    askedAt: input.now,
    state: "open",
    ...input.options === void 0 || input.options.length === 0 ? {} : { options: input.options },
    ...input.context === void 0 || input.context.trim() === "" ? {} : { context: input.context }
  };
}

// src/watchdog.ts
import { readFile as readFile2, rename as rename2, writeFile as writeFile2 } from "node:fs/promises";
import { join as join3 } from "node:path";

// src/takeover.ts
var BOSS_AGENT_INITIATOR = "boss-agent";
function isOurs(execution) {
  return execution.external === true && execution.initiatedBy === BOSS_AGENT_INITIATOR;
}
async function detectTakeover(board, exec, record) {
  if (record.cardId === void 0 || record.cardId === "") return {};
  const card = await board.readCard(exec, record.cardId);
  if (card === void 0) return { error: "board-read-unavailable: could not read card " + record.cardId + ", so takeover could not be checked" };
  const executions = card.task?.executions ?? [];
  const foreign = executions.filter((execution) => !isOurs(execution));
  if (foreign.length === 0) return {};
  const first = foreign[0];
  return {
    yielded: {
      at: Date.now(),
      by: typeof first.initiatedBy === "string" && first.initiatedBy !== "" ? first.initiatedBy : "third-party",
      ...first.id === void 0 ? {} : { executionId: first.id },
      reason: "another party executed card " + record.cardId + " (" + foreign.length + " foreign execution(s)); the boss agent stands down and stops driving this subtask"
    }
  };
}

// src/liveness.ts
var TERMINAL_STATES = ["done", "failed", "blocked"];
function oldestQuestion(open) {
  return open.reduce((value, question) => value === void 0 ? question.askedAt : Math.min(value, question.askedAt), void 0);
}
function judgeLiveness(input) {
  const record = input.record;
  const unchanged = (basis, reason) => ({
    state: record.state,
    basis,
    ...reason === void 0 ? {} : { reason },
    changed: false
  });
  if (record.mode === "board-fallback") return unchanged("board-fallback");
  if (record.yielded !== void 0) return unchanged("yielded");
  if (record.closed !== void 0) return unchanged("closed");
  if (TERMINAL_STATES.includes(record.state)) return unchanged("terminal");
  const open = openQuestions(record);
  if (record.state === "waiting_answer") {
    const oldest = oldestQuestion(open);
    if (oldest === void 0) {
      return { state: "running", basis: "waiting-stale-state", reason: "waiting_answer with no open question", changed: true };
    }
    if (input.now - oldest > input.waitingMinutes * 6e4) {
      return {
        state: "stalled",
        basis: "waiting-expired",
        reason: "question " + (open[0]?.id ?? "") + " waited longer than " + input.waitingMinutes + " minute(s) without an answer",
        changed: true
      };
    }
    return unchanged("unchanged");
  }
  if (input.probe.kind === "unknown") return unchanged("probe-unknown", input.probe.reason);
  if (record.state === "stalled") {
    const hasReport = Object.keys(record.result ?? {}).length > 0 || input.lastReplyHasReport;
    if (!hasReport) {
      return unchanged("stalled-hold", "stalled: nothing has been delivered since the stall was recorded (answer it, or close it)");
    }
  }
  if (input.probe.kind === "lost") {
    return { state: "failed", basis: "session-lost", reason: "session-lost: " + input.probe.reason, changed: true };
  }
  if (turnClosed(input.probe.events)) {
    const endedAt = lastTurnEnd(input.probe.events);
    if (endedAt !== void 0 && record.lastNudgeAt !== void 0 && endedAt <= record.lastNudgeAt) {
      return unchanged("awaiting-resume", "the last turn ended before the boss delivered its answer; the child has not started its next turn yet");
    }
    if (open.length > 0) {
      return { state: "waiting_answer", basis: "questions-open", reason: "turn ended with " + open.length + " open question(s)", changed: true };
    }
    const hasReport = Object.keys(record.result ?? {}).length > 0 || input.lastReplyHasReport;
    if (!hasReport) {
      return {
        state: "failed",
        basis: "ended-without-report",
        reason: "ended-without-report: the last turn ended and the worker delivered no structured report",
        changed: true
      };
    }
    return unchanged("unchanged");
  }
  const newest = input.probe.events.reduce((value, event) => Math.max(value, event.time), record.lastActivityAt);
  if (input.now - newest > input.stallMinutes * 6e4) {
    return {
      state: "stalled",
      basis: "silent",
      reason: "silent: no session event for longer than " + input.stallMinutes + " minute(s)",
      changed: true
    };
  }
  return unchanged("unchanged");
}
function isSettled(state) {
  return state === "done" || state === "failed" || state === "blocked" || state === "yielded";
}

// src/watchdog.ts
function messageOf2(error) {
  return error instanceof Error ? error.message : String(error);
}
function isSessionLost(error) {
  const code = String(error?.code ?? "");
  const text = (code + " " + messageOf2(error)).toLowerCase();
  return text.includes("session/not-found") || text.includes("not found") || text.includes("no such session");
}
async function probeSession(gateway, sessionId) {
  if (sessionId === "") return { kind: "lost", reason: "the subtask record has no session id" };
  try {
    return { kind: "ok", events: await gateway.recentEvents(sessionId) };
  } catch (error) {
    return isSessionLost(error) ? { kind: "lost", reason: messageOf2(error) } : { kind: "unknown", reason: messageOf2(error) };
  }
}
function replyHasReport(text) {
  const pattern = new RegExp(String.fromCharCode(96, 96, 96) + "(?:json)?\\s*\\n([\\s\\S]*?)" + String.fromCharCode(96, 96, 96), "gu");
  for (const match of text.matchAll(pattern)) {
    try {
      const parsed = JSON.parse(match[1]);
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) return true;
    } catch {
    }
  }
  return false;
}
async function cardFacts(board, exec, record) {
  if (record.cardId === void 0 || record.cardId === "") return { ok: false, note: "board-fallback subtask has no card id, so its state cannot be read" };
  const card = await board.readCard(exec, record.cardId);
  if (card === void 0 || card.task === void 0) return { ok: false, note: "the subtask card " + record.cardId + " could not be read" };
  const status = typeof card.task.status === "string" ? card.task.status : "";
  const mapped = status === "done" || status === "verified" ? "done" : status === "failed" ? "failed" : status === "running" ? "running" : "queued";
  return {
    ok: true,
    cardStatus: status,
    state: mapped,
    executions: (card.task.executions ?? []).map((execution) => ({
      ...typeof execution.result === "string" ? { result: execution.result } : {},
      ...typeof execution.initiatedBy === "string" ? { initiatedBy: execution.initiatedBy } : {},
      ...execution.external === true ? { external: true } : {},
      ...typeof execution.sessionId === "string" ? { sessionId: execution.sessionId } : {}
    }))
  };
}
async function markTakeovers(deps, exec, ledger) {
  const marked = [];
  const notes = [];
  const audit = [];
  for (const [subtaskId, record] of Object.entries(ledger.subtasks ?? {})) {
    if (record === void 0) continue;
    if (record.yielded !== void 0) continue;
    if (record.state === "done" || record.state === "failed" || record.state === "blocked") continue;
    if (record.mode === "board-fallback") continue;
    if (record.cardId === void 0 || record.cardId === "") continue;
    const card = await deps.board().readCard(exec, record.cardId);
    if (card === void 0) {
      notes.push(subtaskId + ": board-read-unavailable: could not read card " + record.cardId + ", so takeover could not be checked");
      continue;
    }
    const foreign = (card.task?.executions ?? []).filter((execution) => !(execution.external === true && execution.initiatedBy === BOSS_AGENT_INITIATOR));
    if (foreign.length === 0) continue;
    const first = foreign[0];
    const by = typeof first.initiatedBy === "string" && first.initiatedBy !== "" ? first.initiatedBy : "third-party";
    record.yielded = {
      at: Date.now(),
      by,
      ...first.id === void 0 ? {} : { executionId: first.id },
      reason: "another party executed card " + record.cardId + " (" + foreign.length + " foreign execution(s)); the boss agent stands down and stops driving this subtask"
    };
    record.state = "yielded";
    record.lastActivityAt = record.yielded.at;
    marked.push(subtaskId);
    audit.push({
      subtaskId,
      ...record.taskKey === void 0 ? {} : { taskKey: record.taskKey },
      product: record.product,
      workspacePath: record.workspacePath,
      sessionId: record.sessionId,
      cardId: record.cardId,
      actor: by,
      detail: record.yielded
    });
    await projectSubtask(deps, exec, record, "yielded");
  }
  return { marked, notes, audit };
}
function stateTag(state) {
  return "boss:" + state;
}
async function projectSubtask(deps, exec, record, state) {
  if (!readSwitch(deps.config(), "boardMirror")) return void 0;
  if (record.cardId === void 0 || record.cardId === "") return void 0;
  const write = await deps.board().updateTags(exec, record.cardId, [stateTag(state)]);
  return write.ok ? void 0 : write.warning;
}
async function projectParent(deps, exec, ledger, taskKey) {
  if (!readSwitch(deps.config(), "boardMirror")) return void 0;
  const task = ledger.tasks?.[taskKey];
  const parentCardId = task?.parentCardId;
  if (parentCardId === void 0 || parentCardId === "") return void 0;
  const ids = task?.subtaskIds ?? Object.entries(ledger.subtasks ?? {}).filter(([, record]) => record?.taskKey === taskKey).map(([id]) => id);
  if (ids.length === 0) return void 0;
  const settled = ids.filter((id) => {
    const state = ledger.subtasks[id]?.state;
    return state === "done" || state === "failed" || state === "blocked" || state === "yielded";
  }).length;
  const managed = ["boss:progress=" + settled + "/" + ids.length];
  if (task?.finished !== void 0) managed.push("boss:finished");
  const write = await deps.board().updateTags(exec, parentCardId, managed);
  return write.ok ? void 0 : write.warning;
}
async function runPoll(deps, exec, options = {}) {
  const now = options.now ?? Date.now();
  const config = deps.config();
  const stallMinutes = readStallMinutes(config);
  const waitingMinutes = readWaitingMinutes(config);
  let ledger = await readLedgerSerialized(deps.ledgerPath());
  const takeover = await markTakeovers(deps, exec, ledger);
  if (takeover.marked.length > 0) {
    await updateLedger(deps.ledgerPath(), (current) => {
      for (const id of takeover.marked) {
        const target = current.subtasks[id];
        const source = ledger.subtasks[id];
        if (target === void 0 || source?.yielded === void 0) continue;
        target.yielded = source.yielded;
        target.state = "yielded";
        target.lastActivityAt = source.yielded.at;
      }
    });
    for (const entry of takeover.audit) void appendAudit(deps.auditDir(), "takeover", entry);
    ledger = await readLedgerSerialized(deps.ledgerPath());
  }
  for (const note of takeover.notes) void appendAudit(deps.auditDir(), "error", { actor: "boss-agent", detail: { note } });
  const boardUpdates = [];
  for (const [id, record] of Object.entries(ledger.subtasks ?? {})) {
    if (record?.mode !== "board-fallback") continue;
    if (record.yielded !== void 0 || record.closed !== void 0) continue;
    const facts = await cardFacts(deps.board(), exec, record).catch(() => void 0);
    if (facts?.state === void 0 || facts.state === record.state) continue;
    boardUpdates.push({ id, from: record.state, to: facts.state });
  }
  const gateway = (() => {
    try {
      return deps.gateway();
    } catch (error) {
      void appendAudit(deps.auditDir(), "error", { actor: "boss-agent", detail: { note: "gateway unavailable during poll: " + messageOf2(error) } });
      return void 0;
    }
  })();
  const changes = [];
  const warnings = [];
  const notes = [];
  let scanned = 0;
  let skipped = 0;
  for (const [subtaskId, record] of Object.entries(ledger.subtasks ?? {})) {
    if (record === void 0) continue;
    if (record.mode === "board-fallback" || record.yielded !== void 0 || record.closed !== void 0) {
      skipped += 1;
      continue;
    }
    if (record.state === "done" || record.state === "failed" || record.state === "blocked") {
      skipped += 1;
      continue;
    }
    if (gateway === void 0) {
      skipped += 1;
      continue;
    }
    scanned += 1;
    const probe = await probeSession(gateway, record.sessionId);
    let lastReplyHasReport = false;
    if (probe.kind === "ok" && Object.keys(record.result ?? {}).length === 0) {
      const closed = (() => {
        try {
          return probe.events.length > 0;
        } catch {
          return false;
        }
      })();
      if (closed) {
        const text = await gateway.lastAssistantText(record.sessionId).catch(() => "");
        lastReplyHasReport = replyHasReport(text);
      }
    }
    const verdict = judgeLiveness({ record, probe, lastReplyHasReport, now, stallMinutes, waitingMinutes });
    const projection = await projectSubtask(deps, exec, record, verdict.state);
    if (projection !== void 0) warnings.push(projection);
    if (!verdict.changed) {
      if (verdict.basis === "probe-unknown" && verdict.reason !== void 0) notes.push(subtaskId + ": " + verdict.reason);
      continue;
    }
    changes.push({
      subtaskId,
      ...record.taskKey === void 0 ? {} : { taskKey: record.taskKey },
      product: record.product,
      from: record.state,
      to: verdict.state,
      basis: verdict.basis,
      ...verdict.reason === void 0 ? {} : { reason: verdict.reason }
    });
  }
  if (changes.length === 0 && boardUpdates.length === 0) {
    return { scanned, skipped, changed: [], flipped: [], yielded: takeover.marked, warnings, notes, ledger };
  }
  const settledNow = [];
  await updateLedger(deps.ledgerPath(), (current) => {
    for (const change of changes) {
      const target = current.subtasks[change.subtaskId];
      if (target === void 0 || target.state !== change.from) continue;
      target.state = change.to;
      target.lastActivityAt = now;
      if (change.to === "failed" && change.reason !== void 0) {
        target.result = { ...target.result ?? {}, reason: change.reason };
      }
      if ((change.to === "done" || change.to === "failed") && target.closed === void 0) {
        const outcome = change.to === "done" ? "succeeded" : "failed";
        settledNow.push({ subtaskId: change.subtaskId, record: { ...target }, outcome, reason: change.reason ?? "state " + change.to });
      }
    }
    for (const update of boardUpdates) {
      const target = current.subtasks[update.id];
      if (target === void 0 || target.state !== update.from) continue;
      target.state = update.to;
      target.lastActivityAt = now;
    }
  });
  ledger = await readLedgerSerialized(deps.ledgerPath());
  for (const change of changes) {
    const record = ledger.subtasks[change.subtaskId];
    if (record === void 0) continue;
    void appendAudit(deps.auditDir(), "state-change", {
      subtaskId: change.subtaskId,
      ...change.taskKey === void 0 ? {} : { taskKey: change.taskKey },
      product: change.product,
      workspacePath: record.workspacePath,
      sessionId: record.sessionId,
      ...record.cardId === void 0 ? {} : { cardId: record.cardId },
      actor: options.source ?? "watchdog",
      mode: record.mode ?? "session",
      detail: { from: change.from, to: change.to, basis: change.basis, reason: change.reason }
    });
    const warning = await projectSubtask(deps, exec, record, change.to);
    if (warning !== void 0) warnings.push(warning);
  }
  for (const entry of settledNow) {
    if (!readSwitch(config, "boardMirror")) break;
    const record = ledger.subtasks[entry.subtaskId];
    if (record?.cardId === void 0 || record.cardId === "") continue;
    if (record.settled !== void 0) continue;
    const write = await deps.board().recordOutcome(exec, record.cardId, entry.outcome, entry.reason);
    if (write.ok) {
      await updateLedger(deps.ledgerPath(), (current) => {
        const target = current.subtasks[entry.subtaskId];
        if (target === void 0) return;
        target.settled = { at: Date.now(), outcome: entry.outcome, cardId: record.cardId };
      });
    } else if (write.warning !== void 0) {
      warnings.push(write.warning);
    }
  }
  ledger = await readLedgerSerialized(deps.ledgerPath());
  for (const taskKey of new Set(changes.map((change) => change.taskKey).filter((key) => key !== void 0))) {
    const warning = await projectParent(deps, exec, ledger, taskKey);
    if (warning !== void 0) warnings.push(warning);
  }
  const flipped = changes.filter((change) => change.to === "stalled" && change.basis === "waiting-expired").map((change) => change.subtaskId);
  return { scanned, skipped, changed: changes, flipped, yielded: takeover.marked, warnings, notes, ledger };
}
function snapshotOf(ledger, filter, cardStatuses2) {
  const snapshot = { states: {}, questions: {}, reports: {}, cards: {} };
  for (const [id, record] of Object.entries(ledger.subtasks ?? {})) {
    if (record === void 0) continue;
    if (filter.subtaskId !== void 0 && id !== filter.subtaskId) continue;
    if (filter.taskKey !== void 0 && record.taskKey !== filter.taskKey) continue;
    snapshot.states[id] = record.state;
    snapshot.questions[id] = openQuestions(record).length;
    snapshot.reports[id] = Object.keys(record.result ?? {}).length;
    snapshot.cards[id] = cardStatuses2[id] ?? record.cardId ?? "";
  }
  return snapshot;
}
function diffSnapshots(before, after) {
  const changes = [];
  for (const id of Object.keys(after.states)) {
    if (before.states[id] === void 0) {
      changes.push({ kind: "added", subtaskId: id, to: after.states[id] });
      continue;
    }
    if (before.states[id] !== after.states[id]) changes.push({ kind: "state", subtaskId: id, from: before.states[id], to: after.states[id] });
    if ((before.questions[id] ?? 0) !== (after.questions[id] ?? 0)) {
      changes.push({ kind: "question", subtaskId: id, from: before.questions[id] ?? 0, to: after.questions[id] ?? 0 });
    }
    if ((before.reports[id] ?? 0) !== (after.reports[id] ?? 0)) {
      changes.push({ kind: "report", subtaskId: id, from: before.reports[id] ?? 0, to: after.reports[id] ?? 0 });
    }
    if ((before.cards[id] ?? "") !== (after.cards[id] ?? "")) changes.push({ kind: "card", subtaskId: id, from: before.cards[id] ?? "", to: after.cards[id] ?? "" });
  }
  for (const id of Object.keys(before.states)) {
    if (after.states[id] === void 0) changes.push({ kind: "removed", subtaskId: id, from: before.states[id] });
  }
  return changes;
}
async function cardStatuses(deps, exec, ledger, filter) {
  const statuses = {};
  if (!readSwitch(deps.config(), "boardMirror")) return statuses;
  for (const [id, record] of Object.entries(ledger.subtasks ?? {})) {
    if (record?.cardId === void 0 || record.cardId === "") continue;
    if (filter.subtaskId !== void 0 && id !== filter.subtaskId) continue;
    if (filter.taskKey !== void 0 && record.taskKey !== filter.taskKey) continue;
    const facts = await cardFacts(deps.board(), exec, record).catch(() => void 0);
    if (facts?.cardStatus !== void 0) statuses[id] = facts.cardStatus;
  }
  return statuses;
}
var baselines = /* @__PURE__ */ new Map();
async function waitForChanges(deps, exec, filter, timeoutMs) {
  ensureWatchdog(deps, exec);
  const key = (filter.taskKey ?? "") + "|" + (filter.subtaskId ?? "");
  const started = Date.now();
  const deadline = started + timeoutMs;
  const baseline = baselines.get(key);
  let scanned = 0;
  const observe = async () => {
    const report = await runPoll(deps, exec, { source: "boss_watch" });
    scanned += report.scanned;
    const ledger = report.ledger;
    const statuses = await cardStatuses(deps, exec, ledger, filter);
    return { snapshot: snapshotOf(ledger, filter, statuses), ledger };
  };
  if (baseline === void 0) {
    const first = await observe();
    baselines.set(key, first.snapshot);
    return {
      baseline: true,
      timedOut: false,
      waitedMs: Date.now() - started,
      changes: [],
      scanned,
      states: first.snapshot.states,
      note: "baseline established; call again to wait for the next change"
    };
  }
  let changes = [];
  let snapshot = baseline;
  while (Date.now() < deadline) {
    const observed = await observe();
    changes = diffSnapshots(baseline, observed.snapshot);
    snapshot = observed.snapshot;
    if (changes.length > 0) {
      baselines.set(key, snapshot);
      void appendAudit(deps.auditDir(), "watch", {
        actor: "boss-agent",
        ...filter.taskKey === void 0 ? {} : { taskKey: filter.taskKey },
        ...filter.subtaskId === void 0 ? {} : { subtaskId: filter.subtaskId },
        detail: { changes: changes.length, kinds: [...new Set(changes.map((change) => change.kind))], waitedMs: Date.now() - started }
      });
      return { baseline: false, timedOut: false, waitedMs: Date.now() - started, changes, scanned, states: snapshot.states, note: "changed" };
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await new Promise((resolve) => setTimeout(resolve, Math.min(2e3, remaining)));
  }
  baselines.set(key, snapshot);
  void appendAudit(deps.auditDir(), "watch", {
    actor: "boss-agent",
    ...filter.taskKey === void 0 ? {} : { taskKey: filter.taskKey },
    ...filter.subtaskId === void 0 ? {} : { subtaskId: filter.subtaskId },
    detail: { changes: 0, waitedMs: Date.now() - started, timedOut: true }
  });
  return { baseline: false, timedOut: true, waitedMs: Date.now() - started, changes: [], scanned, states: snapshot.states, note: "no change within the window" };
}
var instances = /* @__PURE__ */ new Map();
function watchdogStatePath(deps) {
  return join3(deps.auditDir(), "watchdog-state.json");
}
async function readStateFile(deps) {
  try {
    const text = await readFile2(watchdogStatePath(deps), "utf8");
    const parsed = JSON.parse(text);
    return typeof parsed === "object" && parsed !== null ? parsed : void 0;
  } catch {
    return void 0;
  }
}
async function writeStateFile(deps, state) {
  try {
    const path = watchdogStatePath(deps);
    const temp = path + ".tmp-" + process.pid;
    await writeFile2(temp, JSON.stringify(state, null, 2), "utf8");
    await rename2(temp, path);
  } catch (error) {
    await appendAudit(deps.auditDir(), "error", { actor: "watchdog", detail: { note: "watchdog-state-write-failed: " + messageOf2(error) } });
  }
}
function errorDigest(error) {
  const message = messageOf2(error);
  const stack = error instanceof Error && typeof error.stack === "string" ? error.stack.split("\n").slice(0, 4).join(" | ") : "";
  return stack === "" ? message : message + " @ " + stack;
}
function setWatchdogFault(message) {
  injectedFault = message;
}
function watchdogFaultArmed() {
  return injectedFault !== void 0;
}
var injectedFault;
async function cycleOnce(deps, exec, instance, onError) {
  const state = instance.state;
  try {
    if (injectedFault !== void 0) throw new Error(injectedFault);
    const report = await runPoll(deps, exec, { source: "watchdog" });
    state.cycles += 1;
    state.lastPollAt = Date.now();
    delete state.lastError;
    await appendAudit(deps.auditDir(), "poll", {
      actor: "watchdog",
      detail: {
        scanned: report.scanned,
        skipped: report.skipped,
        changed: report.changed.length,
        yielded: report.yielded.length,
        warnings: report.warnings.length,
        cycles: state.cycles,
        pollSeconds: state.pollSeconds
      }
    });
  } catch (error) {
    const digest = errorDigest(error);
    state.lastError = digest;
    await appendAudit(deps.auditDir(), "watchdog-error", {
      actor: "watchdog",
      detail: {
        error: messageOf2(error),
        stack: error instanceof Error && typeof error.stack === "string" ? error.stack.split("\\n").slice(0, 8) : [],
        cycles: state.cycles,
        pollSeconds: state.pollSeconds
      }
    });
    onError?.(error);
  } finally {
    await writeStateFile(deps, state);
  }
}
function startWatchdog(deps, exec, onError) {
  const seconds = readPollSeconds(deps.config());
  const key = deps.auditDir();
  const previous = instances.get(key);
  const carried = previous?.state;
  if (previous !== void 0) {
    clearInterval(previous.handle);
    previous.state.stoppedReason = "restarted";
    instances.delete(key);
  }
  if (seconds <= 0) {
    if (carried !== void 0) {
      carried.stoppedReason = "pollSeconds=0";
      void writeStateFile(deps, carried);
    }
    return void 0;
  }
  const state = {
    pid: process.pid,
    appliedAt: Date.now(),
    applyCount: (carried?.applyCount ?? 0) + 1,
    cycles: 0,
    ...carried?.lastPollAt === void 0 ? {} : { lastPollAt: carried.lastPollAt },
    pollSeconds: seconds,
    ...carried?.disposeCount === void 0 ? {} : { disposeCount: carried.disposeCount }
  };
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    void cycleOnce(deps, exec, { handle: timer, state }, onError).finally(() => {
      running = false;
    });
  }, seconds * 1e3);
  if (typeof timer === "object" && timer !== null && "unref" in timer) timer.unref();
  const instance = { handle: timer, state };
  instances.set(key, instance);
  void writeStateFile(deps, state);
  return {
    stop: (reason) => {
      clearInterval(timer);
      state.stoppedReason = reason ?? "stopped";
      state.disposeCount = (state.disposeCount ?? 0) + 1;
      instances.delete(key);
      void writeStateFile(deps, state);
    },
    cycles: () => state.cycles
  };
}
function ensureWatchdog(deps, exec, onError) {
  const existing = instances.get(deps.auditDir());
  const seconds = readPollSeconds(deps.config());
  if (existing !== void 0 && existing.state.pollSeconds === seconds && seconds > 0) return {
    stop: (reason) => {
      clearInterval(existing.handle);
      existing.state.stoppedReason = reason ?? "stopped";
      existing.state.disposeCount = (existing.state.disposeCount ?? 0) + 1;
      instances.delete(deps.auditDir());
      void writeStateFile(deps, existing.state);
    },
    cycles: () => existing.state.cycles
  };
  return startWatchdog(deps, exec, onError);
}
async function watchdogHealth(deps, nonTerminalSubtasks) {
  const seconds = readPollSeconds(deps.config());
  const instance = instances.get(deps.auditDir());
  const fromFile = await readStateFile(deps);
  const memory = instance?.state;
  const state = memory ?? fromFile;
  const now = Date.now();
  const candidates = [memory?.lastPollAt, fromFile?.lastPollAt].filter((value) => typeof value === "number");
  const lastPollAt = candidates.length === 0 ? void 0 : Math.max(...candidates);
  const lastPollAgoMs = lastPollAt === void 0 ? void 0 : now - lastPollAt;
  const started = instance !== void 0;
  const reasons = [];
  if (seconds > 0 && !started) {
    reasons.push("watchdog-not-started: pollSeconds=" + seconds + " but this process has no timer (pid " + process.pid + ")");
  }
  if (seconds > 0 && nonTerminalSubtasks > 0 && lastPollAgoMs !== void 0 && lastPollAgoMs > seconds * 3e3) {
    reasons.push("poll-overdue: " + nonTerminalSubtasks + " subtask(s) still need watching and the last poll was " + Math.round(lastPollAgoMs / 1e3) + "s ago (> 3 x " + seconds + "s)");
  }
  if (seconds > 0 && state?.stoppedReason !== void 0 && state.stoppedReason !== "restarted") {
    reasons.push("watchdog-stopped: " + state.stoppedReason);
  }
  return {
    pid: process.pid,
    pollSeconds: seconds,
    watchdogStarted: started,
    cycles: instance?.state.cycles ?? 0,
    ...lastPollAt === void 0 ? {} : { lastPollAt, lastPollAgoMs },
    ...state?.lastError === void 0 ? {} : { lastError: state.lastError },
    ...state?.appliedAt === void 0 ? {} : { appliedAt: state.appliedAt },
    ...state?.applyCount === void 0 ? {} : { applyCount: state.applyCount },
    ...state?.stoppedReason === void 0 ? {} : { stoppedReason: state.stoppedReason },
    ...state?.disposeCount === void 0 ? {} : { disposeCount: state.disposeCount },
    nonTerminalSubtasks,
    restartSuspected: reasons.length > 0,
    restartReasons: reasons,
    stateFile: watchdogStatePath(deps),
    stateSource: instance === void 0 ? fromFile === void 0 ? "none" : "file" : "memory"
  };
}

// src/prompt.ts
function bullets(items, fallback) {
  const kept = (items ?? []).map((item) => item.trim()).filter((item) => item !== "");
  if (kept.length === 0) return fallback;
  return kept.map((item) => "- " + item).join("\n");
}
function branchLine(branch) {
  const trimmed = branch?.trim() ?? "";
  return trimmed === "" ? "\u5206\u652F\uFF1A\u6CBF\u7528\u8BE5\u5DE5\u4F5C\u533A\u5F53\u524D\u5206\u652F\u3002\u4E0D\u8981\u65B0\u5EFA\u5206\u652F\u3001\u4E0D\u8981\u5207\u6362\u5206\u652F\u3002" : "\u5206\u652F\uFF1A`" + trimmed + "`\u3002\u5DF2\u5B9A\uFF0C\u4E0D\u8981\u5207\u6362\u3001\u4E0D\u8981\u65B0\u5EFA\u522B\u7684\u5206\u652F\u3002";
}
function buildTaskBook(input) {
  return [
    "# 1. \u4F60\u662F\u8C01",
    "\u4F60\u662F\u88AB\u6D3E\u53D1\u7684\u6267\u884C\u8005\uFF0C\u53EA\u5728\u76EE\u6807\u5DE5\u4F5C\u533A `" + input.workspacePath + "` \u5185\u5E72\u6D3B\u3002\u4F60\u770B\u4E0D\u5230\u6D3E\u53D1\u8005\u7684\u5BF9\u8BDD\uFF0C\u8FD9\u4EFD\u4EFB\u52A1\u4E66\u5C31\u662F\u4F60\u624B\u4E0A\u7684\u5168\u90E8\u4FE1\u606F\u3002",
    "",
    "# 2. \u4EFB\u52A1\u539F\u6587",
    input.goal.trim(),
    "",
    "# 3. \u8FB9\u754C",
    bullets(
      input.boundary,
      "- \u672A\u989D\u5916\u9650\u5B9A\u3002\u53EA\u6539\u5B8C\u6210\u4EFB\u52A1\u6240\u5FC5\u9700\u7684\u6587\u4EF6\uFF0C\u4E0D\u8981\u987A\u5E26\u91CD\u6784\u3001\u4E0D\u8981\u52A8\u65E0\u5173\u6587\u4EF6\u3002"
    ),
    "",
    "# 4. \u5DF2\u5B9A\u7ED3\u8BBA\uFF08\u4E0D\u8981\u518D\u95EE\uFF0C\u4E0D\u8981\u81EA\u5DF1\u6311\u5DE5\u4F5C\u533A\uFF09",
    "- \u5DE5\u4F5C\u533A\uFF1A`" + input.workspacePath + "`\u3002\u8FD9\u5C31\u662F\u4F60\u7684\u843D\u70B9\uFF0C\u4E0D\u8981\u6362\u5230\u522B\u7684\u5DE5\u4F5C\u533A\u3002",
    "- " + branchLine(input.branch),
    "- \u4EA7\u54C1/\u4E3B\u9898\uFF1A" + input.product,
    "- \u8FD9\u4E9B\u51B3\u5B9A\u5DF2\u7531\u6D3E\u53D1\u8005\u62CD\u677F\u3002\u7F3A\u4FE1\u606F\u65F6\u6309\u73B0\u6709\u4EE3\u7801\u548C\u7EA6\u5B9A\u81EA\u5DF1\u5224\u65AD\uFF0C\u628A\u5224\u65AD\u5199\u8FDB\u56DE\u62A5\u7684 open \u5B57\u6BB5\u3002",
    "",
    "# 5. \u9A8C\u6536\u6807\u51C6",
    bullets(
      input.acceptance,
      "- \u6539\u52A8\u540E\u7684\u6784\u5EFA/\u6D4B\u8BD5\u901A\u8FC7\uFF0C\u5E76\u4E14\u4F60\u80FD\u7ED9\u51FA\u53EF\u590D\u6838\u7684\u8BC1\u636E\uFF08\u547D\u4EE4\u3001\u9000\u51FA\u7801\u3001\u8F93\u51FA\u5C3E\u90E8\uFF09\u3002"
    ),
    "",
    "# 6. \u56DE\u62A5\u683C\u5F0F",
    "\u6536\u5C3E\u65F6**\u8C03\u7528 boss_report \u5DE5\u5177**\u628A\u7ED3\u679C\u4EA4\u56DE\uFF0C\u5B57\u6BB5\u4E0E\u4E0B\u9762\u4E00\u81F4\uFF08\u6CA1\u6709\u5185\u5BB9\u5C31\u7ED9\u7A7A\u6570\u7EC4/\u7A7A\u5B57\u7B26\u4E32\uFF0C\u4E0D\u8981\u7701\u7565\u5B57\u6BB5\uFF09\u3002",
    "boss_report \u7528\u4E0D\u4E86\u65F6\uFF08\u5DE5\u5177\u4E0D\u5728\u4F60\u7684\u5217\u8868\u91CC\uFF09\uFF0C\u9000\u800C\u6C42\u5176\u6B21\uFF1A\u6700\u540E\u4E00\u6761\u56DE\u590D\u91CC\u7ED9\u4E00\u4E2A ```json \u4EE3\u7801\u5757\uFF0C\u5185\u5BB9\u76F8\u540C\u3002",
    "\u8981\u62CD\u677F\u4F46\u4EFB\u52A1\u4E66\u6CA1\u5B9A\u7684\uFF0C\u8C03\u7528 boss_ask_parent \u63D0\u4E00\u4E2A\u95EE\u9898\uFF08\u4E0D\u8981\u95EE\u7528\u6237\uFF09\uFF0C\u7136\u540E\u7EE7\u7EED\u505A\u80FD\u505A\u7684\u90E8\u5206\u3002",
    "",
    "",
    "```json",
    "{",
    '  "summary": "\u4E00\u53E5\u8BDD\u8BF4\u6E05\u505A\u4E86\u4EC0\u4E48\u3001\u7ED3\u679C\u5982\u4F55",',
    '  "changedFiles": ["\u76F8\u5BF9\u5DE5\u4F5C\u533A\u6839\u7684\u8DEF\u5F84"],',
    '  "commands": [{ "cmd": "\u5B9E\u9645\u6267\u884C\u7684\u547D\u4EE4", "exit": 0, "tail": "\u8F93\u51FA\u5C3E\u90E8\u82E5\u5E72\u884C" }],',
    '  "evidence": ["\u53EF\u590D\u6838\u7684\u8BC1\u636E\uFF0C\u4F8B\u5982\u6D4B\u8BD5\u540D\u3001\u65E5\u5FD7\u884C\u3001\u4EA7\u7269\u8DEF\u5F84"],',
    '  "artifacts": ["\u4EA7\u7269\u6216\u62A5\u544A\u7684\u7EDD\u5BF9\u8DEF\u5F84"],',
    '  "branch": "\u5B9E\u9645\u6240\u5728\u5206\u652F",',
    '  "open": ["\u672A\u5B8C\u6210 / \u6709\u98CE\u9669 / \u9700\u8981\u51B3\u7B56\u7684\u70B9\uFF0C\u6CA1\u6709\u5C31\u7A7A\u6570\u7EC4"]',
    "}",
    "```",
    "",
    "boss_report \u5DF2\u7ECF\u4EA4\u56DE\u7684\uFF0C\u4E0D\u5FC5\u518D\u8D34\u4E00\u904D\uFF1B\u4E24\u8005\u90FD\u6CA1\u6709\uFF0C\u8FD9\u6B21\u6D3E\u53D1\u6309 failed \u6536\u5C3E\u3002",
    "",
    "# 7. \u7EA2\u7EBF",
    "- \u4E0D\u76F4\u63A5\u95EE\u7528\u6237\uFF08\u4F60\u6CA1\u6709\u8FD9\u4E2A\u901A\u9053\uFF09\u3002\u8981\u7528\u6237\u62CD\u677F\u5C31 boss_ask_parent\uFF1B\u5176\u4F59\u963B\u585E\u5199\u8FDB open\uFF0C\u5E76\u628A\u5DF2\u5C1D\u8BD5\u7684\u52A8\u4F5C\u5199\u8FDB commands\u3002",
    "- \u4E0D\u6267\u884C git reset / git clean / git stash\uFF0C\u4E5F\u4E0D\u7528\u5B83\u4EEC\u201C\u6E05\u7406\u201D\u5DE5\u4F5C\u533A\u3002",
    "- \u4E0D\u8DE8\u5DE5\u4F5C\u533A\u6539\u52A8\uFF1A\u53EA\u78B0 `" + input.workspacePath + "` \u4E0B\u7684\u6587\u4EF6\u3002",
    "- \u4E0D\u518D\u6D3E subagent\uFF0C\u4E5F\u4E0D\u518D\u6D3E\u522B\u7684\u6267\u884C\u8005\u3002",
    ""
  ].join("\n");
}
function buildTaskCore(input) {
  return [
    "# 1. \u8FD9\u6B21 boss \u4EFB\u52A1",
    input.title,
    "",
    "# 2. \u4EFB\u52A1\u4E0A\u4E0B\u6587",
    input.goal.trim(),
    "",
    "# 3. \u7ED3\u6784",
    "- \u4EFB\u52A1\u6807\u8BC6\uFF1A" + input.taskKey + "\uFF08\u540C\u4E00 taskKey \u7684\u5B50\u4EFB\u52A1\u90FD\u6302\u5728\u8FD9\u5F20\u5361\u4E0B\u9762\uFF09",
    "- \u4EA7\u54C1/\u4E3B\u9898\uFF1A" + input.product,
    "- \u4E0B\u9762\u6BCF\u5F20\u5B50\u5361\u662F\u4E00\u4E2A\u6267\u884C\u5355\u5143\uFF1A\u5DE5\u4F5C\u533A\u3001\u5206\u652F\u3001\u8FB9\u754C\u4E0E\u56DE\u62A5\u8981\u6C42\u90FD\u5199\u5728\u5404\u81EA\u5B50\u5361\u7684\u4EFB\u52A1\u4E66\u91CC\u3002",
    "",
    "# 4. \u8C01\u5728\u9A71\u52A8",
    "\u5B50\u4EFB\u52A1\u7531 dsh-boss-agent \u5728\u76EE\u6807\u5DE5\u4F5C\u533A\u91CC\u5404\u5F00\u4E00\u4E2A\u771F\u5B9E\u4F1A\u8BDD\u6267\u884C\uFF0C**\u4E0D\u8981\u5728\u770B\u677F\u4E0A\u624B\u52A8 run \u8FD9\u4E9B\u5B50\u5361**\uFF1A",
    "\u90A3\u4F1A\u4E3A\u540C\u4E00\u5DE5\u4F5C\u533A\u518D\u5F00\u4E00\u4E2A\u4F1A\u8BDD\uFF0C\u4E0E boss \u9A71\u52A8\u7684\u90A3\u4E2A\u5F62\u6210\u53CC\u5199\u3002",
    ""
  ].join("\n");
}
function sessionTitle(product, goal) {
  const head = goal.replace(/\s+/g, " ").trim().slice(0, 40);
  return "[boss] " + product + ":" + head;
}

// src/git.ts
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
var run = promisify(execFile);
var MAX_FILES = 2e4;
function porcelainPath(line) {
  if (line.length < 4) return void 0;
  let path = line.slice(3);
  const arrow = path.indexOf(" -> ");
  if (arrow !== -1) path = path.slice(arrow + 4);
  path = path.trim();
  if (path.startsWith('"') && path.endsWith('"')) path = path.slice(1, -1);
  return path === "" ? void 0 : path;
}
function digestOf(files) {
  return createHash("sha256").update([...files].sort().join("\n")).digest("hex").slice(0, 16);
}
async function readGitState(dir) {
  let porcelain;
  try {
    const result = await run("git", ["-C", dir, "status", "--porcelain"], { maxBuffer: 64 * 1024 * 1024 });
    porcelain = String(result.stdout);
  } catch (error) {
    return { branch: "", files: [], digest: digestOf([]), reason: "git status failed: " + messageOf3(error) };
  }
  const files = [];
  for (const line of porcelain.split("\n")) {
    const path = porcelainPath(line);
    if (path !== void 0) files.push(path);
    if (files.length >= MAX_FILES) break;
  }
  files.sort();
  let branch = "";
  let reason;
  try {
    const result = await run("git", ["-C", dir, "branch", "--show-current"]);
    branch = String(result.stdout).trim();
  } catch (error) {
    reason = "git branch failed: " + messageOf3(error);
  }
  return { branch, files, digest: digestOf(files), ...reason === void 0 ? {} : { reason } };
}
function messageOf3(error) {
  return error instanceof Error ? error.message : String(error);
}
function insideBoundary(path, boundary) {
  const target = path.replace(/^\.\//u, "");
  for (const raw of boundary) {
    const entry = raw.trim().replace(/^\.\//u, "").replace(/\/+$/u, "");
    if (entry === "") continue;
    const pattern = entry.split("*").map((part) => part.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")).join("[^/]*");
    const exact = new RegExp("^" + pattern + "$", "u");
    const nested = new RegExp("^" + pattern + "/", "u");
    if (exact.test(target) || nested.test(target)) return true;
  }
  return false;
}
function diffAgainstBaseline(baseline, current) {
  if (current.reason !== void 0) return { added: [], cleared: [], checked: false, note: current.reason };
  const before = new Set(baseline);
  const after = new Set(current.files);
  return {
    added: current.files.filter((path) => !before.has(path)),
    cleared: baseline.filter((path) => !after.has(path)),
    checked: true
  };
}

// src/selection.ts
import { stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
function fromGuard(path, report) {
  const record = report ?? {};
  const workspace = record.workspace ?? {};
  if (Object.keys(workspace).length === 0) {
    return {
      path,
      exists: true,
      registered: false,
      occupied: false,
      usable: true,
      judgedBy: "existence",
      reason: "workspace-not-registered: " + path + " is not a registered DSH Workspace, so occupancy could not be judged and was NOT checked"
    };
  }
  const occupied = workspace.occupied === true;
  const owner = typeof workspace.owner === "string" ? workspace.owner : null;
  const status = typeof workspace.status === "string" ? workspace.status : "";
  const workspaceId = typeof workspace.workspaceId === "string" && workspace.workspaceId !== "" ? workspace.workspaceId : void 0;
  const live = status === "" || status === "live" || status === "ok";
  const holder = owner === null || owner === "none" ? "another session" : owner === "self" ? "this session" : owner === "other" ? "another session" : owner;
  const reason = !live ? 'workspace-not-live: the guard reports status "' + status + '" for ' + path : occupied ? "workspace-occupied: " + path + " is held by " + holder : void 0;
  return {
    path,
    exists: live,
    registered: workspaceId !== void 0,
    ...workspaceId === void 0 ? {} : { workspaceId },
    occupied,
    owner,
    usable: live && !occupied,
    ...reason === void 0 ? {} : { reason },
    judgedBy: "guard"
  };
}
async function judgeWorkspace(input) {
  const path = input.path;
  if (!isAbsolute(path)) {
    return { path, exists: false, registered: false, occupied: false, usable: false, reason: "workspace-not-absolute: " + path, judgedBy: "existence" };
  }
  let exists = false;
  try {
    exists = (await stat(path)).isDirectory();
  } catch {
    exists = false;
  }
  if (!exists) {
    return { path, exists: false, registered: false, occupied: false, usable: false, reason: "workspace-missing: " + path + " does not exist", judgedBy: "existence" };
  }
  if (!input.guardEnabled) {
    return { path, exists: true, registered: true, occupied: false, usable: true, judgedBy: "existence", reason: void 0 };
  }
  let check;
  try {
    check = input.tools()?.get("workspace_guard_check");
  } catch {
    check = void 0;
  }
  if (check === void 0 || typeof check.execute !== "function") {
    return {
      path,
      exists: true,
      registered: true,
      occupied: false,
      usable: true,
      judgedBy: "existence",
      reason: "guard-unavailable: workspace_guard_check is not registered here, so occupancy was NOT checked for " + path
    };
  }
  try {
    const report = await check.execute({ path: await canonicalPath(path) }, input.exec);
    return fromGuard(path, report);
  } catch (error) {
    return {
      path,
      exists: true,
      registered: true,
      occupied: false,
      usable: true,
      judgedBy: "existence",
      reason: "guard-failed: workspace_guard_check threw (" + messageOf4(error) + "), so occupancy was NOT checked for " + path
    };
  }
}
async function selectWorkspace(input) {
  const explicit = (input.explicit ?? "").trim();
  if (explicit !== "") {
    const judgment = await input.judge(explicit);
    return judgment.usable ? { ok: true, path: explicit, judgment, judgments: [judgment] } : { ok: false, reason: judgment.reason ?? "workspace-unusable: " + explicit, judgments: [judgment] };
  }
  const judgments = [];
  for (const candidate of input.candidates) {
    const judgment = await input.judge(candidate);
    judgments.push(judgment);
    if (judgment.usable) return { ok: true, path: candidate, judgment, judgments };
  }
  const detail = judgments.map((item) => item.reason ?? item.path).join(" | ");
  return {
    ok: false,
    reason: judgments.length === 0 ? "no candidate workspaces are configured for this product" : "every candidate workspace is unusable: " + detail,
    judgments
  };
}
function messageOf4(error) {
  return error instanceof Error ? error.message : String(error);
}

// src/tools.ts
var BOSS_TOOL_NAMES = [
  "boss_dispatch",
  "boss_status",
  "boss_collect",
  "boss_close",
  "boss_answer",
  "boss_inbox",
  "boss_summary",
  "boss_finish",
  "boss_watch",
  "boss_health"
];
function renderJson(_args, value) {
  return [{ type: "text", text: JSON.stringify(value, null, 2) }];
}
function json(value) {
  return value;
}
function refused(code, message, extra) {
  return json({ ok: false, code, message, ...extra });
}
function messageOf5(error) {
  return error instanceof Error ? error.message : String(error);
}
var OUTPUT_TAIL_CHARS = 2e3;
function baselinePath(deps, subtaskId) {
  return join4(deps.auditDir(), "baseline", subtaskId + ".json");
}
async function readBaseline(deps, subtaskId) {
  const stored = await readAuditFile(baselinePath(deps, subtaskId));
  return Array.isArray(stored?.files) ? stored.files.filter((item) => typeof item === "string") : void 0;
}
function resolveRoute(deps, product, pinned) {
  if (pinned !== void 0) return pinned;
  const configured = readProduct(deps.config(), product)?.model;
  return configured ?? readBossModel(deps.config());
}
function subtaskView(subtaskId, record) {
  return {
    subtaskId,
    product: record.product,
    goal: record.goal,
    workspacePath: record.workspacePath,
    workspaceId: record.workspaceId,
    branch: record.branch,
    sessionId: record.sessionId,
    state: record.state,
    createdAt: record.createdAt,
    lastActivityAt: record.lastActivityAt,
    ...record.cardId === void 0 ? {} : { cardId: record.cardId },
    ...record.parentCardId === void 0 ? {} : { parentCardId: record.parentCardId },
    ...record.agentPreset === void 0 ? {} : { agentPreset: record.agentPreset },
    ...record.closed === void 0 ? {} : { closed: record.closed },
    ...typeof record.result?.reason === "string" ? { reason: record.result.reason } : {}
  };
}
function deriveState(record, events, stallMinutes, now) {
  const newestTime = events.reduce((value, event) => Math.max(value, event.time), record.lastActivityAt);
  let state = record.state;
  if (state === "running") {
    if (turnClosed(events)) state = "done";
    else if (now - newestTime > stallMinutes * 6e4) state = "stalled";
  }
  return { state, lastActivityAt: newestTime };
}
function parseReport(text) {
  const pattern = new RegExp("```(?:json)?\\s*\\n([\\s\\S]*?)```", "gu");
  const blocks = [...text.matchAll(pattern)];
  for (let index = blocks.length - 1; index >= 0; index -= 1) {
    try {
      const parsed = JSON.parse(blocks[index][1]);
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) return parsed;
    } catch {
    }
  }
  return void 0;
}
async function resolveRegistration(gateway, workspacePath) {
  try {
    const workspaceId = await gateway.resolveWorkspaceId(workspacePath);
    if (workspaceId !== void 0) return { workspaceId };
    return {
      warning: "workspace-not-registered: " + workspacePath + " is not a registered DSH Workspace, so the child session is created with cwd and is NOT listed under any workspace in the GUI. Register the directory as a workspace (or pass a registered workspacePath) to make the session visible there."
    };
  } catch (error) {
    return {
      warning: "workspace-lookup-failed: could not read the workspace registry (" + messageOf5(error) + "), so the child session is created with cwd and is NOT listed under any workspace in the GUI."
    };
  }
}
function isGatewayUnavailable(error) {
  const code = String(error?.code ?? "");
  const haystack = (code + " " + messageOf5(error)).toLowerCase();
  return [
    "service-unavailable",
    "method-unavailable",
    "invocation-unavailable",
    "context-unavailable",
    "definition-unavailable",
    "lookup-unavailable",
    "uplink-overflow",
    "peer-disposed",
    "econnrefused",
    "econnreset",
    "not available",
    "timed out"
  ].some((needle) => haystack.includes(needle));
}
async function verifySubtask(deps, subtaskId, record) {
  const config = deps.config();
  const warnings = [];
  const verification = { warnings };
  const baselineList = await readBaseline(deps, subtaskId);
  let current;
  if (readSwitch(config, "boundaryCheck")) {
    if (baselineList === void 0) {
      verification.boundary = { checked: false, added: [], violations: [], cleared: 0, note: "no baseline audit file for this subtask, so the diff could not be computed" };
      warnings.push("boundary-unchecked: the dispatch recorded no baseline path list for " + subtaskId);
    } else {
      current = await readGitState(record.workspacePath);
      const diff = diffAgainstBaseline(baselineList, current);
      const boundary = record.boundary ?? [];
      const violations = boundary.length === 0 ? [] : diff.added.filter((path) => !insideBoundary(path, boundary));
      const notes = [];
      if (diff.note !== void 0) notes.push(diff.note);
      if (boundary.length === 0 && diff.added.length > 0) notes.push("no boundary was declared, so out-of-boundary cannot be judged");
      verification.boundary = {
        checked: diff.checked,
        added: diff.added,
        violations,
        cleared: diff.cleared.length,
        ...notes.length === 0 ? {} : { note: notes.join("; ") }
      };
      if (violations.length > 0) {
        warnings.push("boundary-violation: " + violations.length + " new change(s) fall outside the declared boundary: " + violations.slice(0, 5).join(", "));
      }
      if (!diff.checked && diff.note !== void 0) warnings.push("boundary-unchecked: " + diff.note);
    }
  }
  if (record.branch !== "") {
    const state = current ?? await readGitState(record.workspacePath);
    if (state.branch !== "") {
      const match = state.branch === record.branch;
      verification.branch = { expected: record.branch, actual: state.branch, match };
      if (!match) {
        warnings.push('branch-mismatch: dispatched on "' + record.branch + '" but ' + record.workspacePath + ' is now on "' + state.branch + '"');
      }
    } else {
      warnings.push("branch-unreadable: could not read the current branch of " + record.workspacePath + (state.reason === void 0 ? "" : " (" + state.reason + ")"));
    }
  }
  return verification;
}
async function settleCard(deps, exec, subtaskId, record, outcome, summary) {
  if (!readSwitch(deps.config(), "boardMirror")) return { settled: false };
  if (record.cardId === void 0 || record.cardId === "") return { settled: false };
  if (record.settled !== void 0) return { settled: true };
  const write = await deps.board().recordOutcome(exec, record.cardId, outcome, summary);
  if (!write.ok) return { warning: write.warning, settled: false };
  await updateLedger(deps.ledgerPath(), (ledger) => {
    const target = ledger.subtasks[subtaskId];
    if (target === void 0) return;
    target.settled = { at: Date.now(), outcome, cardId: record.cardId };
  });
  return { settled: true };
}
var taskLocks = /* @__PURE__ */ new Map();
async function withTaskLock(taskKey, operation) {
  const previous = taskLocks.get(taskKey) ?? Promise.resolve();
  const run2 = previous.then(operation, operation);
  taskLocks.set(taskKey, run2.catch(() => void 0));
  return run2;
}
function goalHead(goal, max = 60) {
  const flat = goal.replace(/\s+/gu, " ").trim();
  return flat.length <= max ? flat : flat.slice(0, max - 3) + "...";
}
function judgmentView(judgment) {
  return {
    path: judgment.path,
    exists: judgment.exists,
    registered: judgment.registered,
    occupied: judgment.occupied,
    ...judgment.owner === void 0 || judgment.owner === null ? {} : { owner: judgment.owner },
    usable: judgment.usable,
    ...judgment.reason === void 0 ? {} : { reason: judgment.reason },
    judgedBy: judgment.judgedBy
  };
}
function buildBossTools(deps) {
  return [
    buildDispatchTool(deps),
    buildStatusTool(deps),
    buildCollectTool(deps),
    buildCloseTool(deps),
    buildAnswerTool(deps),
    buildInboxTool(deps),
    buildSummaryTool(deps),
    buildFinishTool(deps),
    buildWatchTool(deps),
    buildHealthTool(deps)
  ];
}
async function healthSummary(deps, ledger) {
  const nonTerminal = Object.values(ledger.subtasks ?? {}).filter((record) => record !== void 0 && !["done", "failed", "blocked", "yielded"].includes(record.state)).length;
  const health = await watchdogHealth(deps, nonTerminal);
  return {
    pollSeconds: health.pollSeconds,
    watchdogStarted: health.watchdogStarted,
    cycles: health.cycles,
    lastPollAgoMs: health.lastPollAgoMs ?? null,
    ...health.lastError === void 0 ? {} : { lastError: health.lastError },
    restartSuspected: health.restartSuspected,
    ...health.restartReasons.length === 0 ? {} : { restartReasons: health.restartReasons }
  };
}
function ensureWatchdogFor(deps, exec) {
  try {
    return ensureWatchdog(deps, exec, (error) => {
      console.warn("[dsh-boss-agent] watchdog cycle failed: " + messageOf5(error));
    });
  } catch (error) {
    console.warn("[dsh-boss-agent] watchdog could not be started: " + messageOf5(error));
    return void 0;
  }
}
async function refreshLedger(deps, exec) {
  ensureWatchdogFor(deps, exec);
  const report = await runPoll(deps, exec, { source: "tool" });
  return { ledger: report.ledger, flipped: report.flipped, yielded: report.yielded, notes: report.notes, changed: report.changed, warnings: report.warnings };
}
function buildDispatchTool(deps) {
  return defineTool({
    name: "boss_dispatch",
    description: [
      "Dispatch a subtask into ANOTHER workspace by creating a real DSH session in it.",
      "Walks products.<product>.workspaces in order and takes the FIRST candidate that exists and is not occupied by another session (judged by workspace_guard_check); an explicit workspacePath is judged alone and refused when occupied. When no candidate is usable the call returns ok:false with every candidate reason instead of forcing one.",
      "Snapshots the workspace first (branch + changed-path digest, full list in an audit file), so boss_collect can diff the INCREMENT later. A workspace that is already dirty is normal here and never fails a dispatch.",
      'When boardMirror is on, resolves the boss TASK (taskKey) to its parent card \u2014 creating it if this is the first subtask of that task \u2014 and creates this subtask card UNDER it through the board parentId, so the board tree is parent (depth 0) -> subtask (depth 1). The subtask card is tagged "boss-parent:<id8>", pins the workspace and carries the task book as its prompt; the parent carries the whole task goal as its prompt. Cards are never run through the board: the boss-driven session is the only executor.',
      "Creates the child session under the boss-worker preset when presets are on, renames it, pins the route, and queues a self-contained 7-section task book.",
      "Returns { subtaskId, sessionId, workspaceId, workspacePath, branch, parentCardId, cardId, warning? }. Read progress with boss_status and the structured report with boss_collect."
    ].join(" "),
    parameters: {
      product: { type: "string", required: true, description: "Product (or topic) key, used for config lookup and the session title." },
      goal: { type: "string", required: true, description: "The task, written as a self-contained instruction for the child session." },
      boundary: {
        type: "array",
        items: { type: "string" },
        description: "Files, directories or globs the child must stay inside. Anything new outside them is reported as a boundary violation at collect time."
      },
      acceptance: {
        type: "array",
        items: { type: "string" },
        description: "How the child proves the work is done. Omitted: build/tests pass with evidence."
      },
      workspacePath: { type: "string", description: "Absolute workspace path. Omitted: the first candidate for the product that is live and unoccupied." },
      branch: { type: "string", description: "Branch already decided for this task. Omitted: the branch the workspace is on right now, recorded so collect can detect a switch." },
      taskKey: { type: "string", description: "Boss task this subtask belongs to. Several dispatches with the same taskKey land on ONE parent card; omitted: a fresh key is generated for this dispatch alone." },
      taskTitle: { type: "string", description: "Parent card title. Omitted: the goal head plus a suffix, deliberately different from the subtask card title." },
      model: {
        type: "object",
        additionalProperties: false,
        properties: {
          provider: { type: "string", required: true, description: "LLM provider id." },
          model: { type: "string", required: true, description: "Model id." }
        },
        description: "Route for the child session. Omitted: products.<product>.model, else bossModel, else the session default."
      }
    },
    output: {
      schema: { type: "json" },
      render: renderJson
    },
    async execute(args, exec) {
      const product = String(args.product ?? "").trim();
      const goal = String(args.goal ?? "").trim();
      if (product === "") return refused("invalid-argument", "product must not be empty");
      if (goal === "") return refused("invalid-argument", "goal must not be empty");
      const config = deps.config();
      const boundary = (Array.isArray(args.boundary) ? args.boundary : []).filter((item) => typeof item === "string" && item.trim() !== "").map((item) => item.trim());
      const warnings = [];
      const explicit = typeof args.workspacePath === "string" ? args.workspacePath.trim() : "";
      const candidates = readProduct(config, product)?.workspaces ?? [];
      const guardEnabled = readSwitch(config, "guardEnabled");
      const selection = await selectWorkspace({
        candidates,
        ...explicit === "" ? {} : { explicit },
        judge: (path) => judgeWorkspace({ path, guardEnabled, tools: deps.tools, exec })
      });
      if (!selection.ok) {
        return refused("workspace-blocked", selection.reason, {
          candidates: selection.judgments.map(judgmentView)
        });
      }
      const workspacePath = selection.path;
      const chosen = selection.judgment;
      if (chosen.judgedBy === "existence" && chosen.reason !== void 0) warnings.push(chosen.reason);
      const branchArg = typeof args.branch === "string" ? args.branch.trim() : "";
      const baselineState = await readGitState(workspacePath);
      const branch = branchArg !== "" ? branchArg : baselineState.branch;
      const fallback = readFallback(config);
      let gateway;
      let gatewayReason;
      if (fallback !== "board") {
        try {
          gateway = deps.gateway();
        } catch (error) {
          gatewayReason = messageOf5(error);
        }
      }
      const autoFallback = fallback !== "board" && gateway === void 0;
      const boardMode = fallback === "board" || autoFallback;
      if (autoFallback) {
        warnings.push("gateway-unavailable: " + (gatewayReason ?? "the gateway service is not available") + " \u2014 falling back to the task board (mode board-fallback)");
        void appendAudit(deps.auditDir(), "fallback", { product, workspacePath, taskKey: "", mode: "board-fallback", actor: "boss-agent", detail: { reason: gatewayReason } });
      }
      if (boardMode && !readSwitch(config, "boardMirror")) {
        return refused("fallback-needs-board", "fallback=board needs boardMirror: without the task board there is no channel left to execute this subtask", { fallback, boardMirror: false });
      }
      const registration = gateway === void 0 ? {} : await resolveRegistration(gateway, workspacePath);
      if (registration.warning !== void 0) warnings.push(registration.warning);
      const workspaceId = registration.workspaceId ?? chosen.workspaceId;
      const pinned = args.model === void 0 ? void 0 : { provider: String(args.model.provider), model: String(args.model.model) };
      const route = resolveRoute(deps, product, pinned);
      const prompt = buildTaskBook({
        product,
        goal,
        workspacePath,
        ...branch === "" ? {} : { branch },
        ...boundary.length === 0 ? {} : { boundary },
        ...args.acceptance === void 0 ? {} : { acceptance: args.acceptance }
      });
      const subtaskId = "sub-" + crypto.randomUUID();
      const now = Date.now();
      const taskKeyArg = typeof args.taskKey === "string" ? args.taskKey.trim() : "";
      const taskKey = taskKeyArg !== "" ? taskKeyArg : "bt-" + crypto.randomUUID();
      const taskTitle = typeof args.taskTitle === "string" ? args.taskTitle.trim() : "";
      await writeAuditFile(baselinePath(deps, subtaskId), {
        subtaskId,
        product,
        workspacePath,
        branch,
        capturedAt: now,
        files: baselineState.files,
        ...baselineState.reason === void 0 ? {} : { reason: baselineState.reason }
      });
      const baseline = {
        branch: baselineState.branch,
        dirtyFiles: baselineState.files.length,
        digest: baselineState.digest,
        sample: baselineState.files.slice(0, 10),
        capturedAt: now,
        ...baselineState.reason === void 0 ? {} : { reason: baselineState.reason }
      };
      let parentCardId;
      let parentCreated = false;
      let cardId;
      if (readSwitch(config, "boardMirror")) {
        await withTaskLock(taskKey, async () => {
          const replay = await readLedgerSerialized(deps.ledgerPath());
          const knownTask = replay.tasks?.[taskKey];
          const reusable = knownTask?.parentCardId;
          if (reusable !== void 0 && reusable !== "") {
            const existing = await deps.board().readCard(exec, reusable);
            const alive = existing !== void 0 && existing.ok !== false && existing.task?.archivedAt === void 0;
            if (alive) {
              parentCardId = reusable;
            } else {
              warnings.push("parent-card-unavailable: the recorded parent card " + reusable + " for task " + taskKey + " is gone or archived, so a new one was created.");
            }
          }
          if (parentCardId === void 0) {
            const title = taskTitle !== "" ? taskTitle : "[boss] " + product + ": " + goalHead(goal, 40) + "\uFF08\u6574\u4F53\u4EFB\u52A1\uFF09";
            const parent = await deps.board().createCard(exec, {
              title,
              description: "\u8FD9\u6B21 boss \u4EFB\u52A1\u7684\u6574\u4F53\u76EE\u6807\uFF08taskKey " + taskKey + "\uFF09\u3002\u5B50\u4EFB\u52A1\u5361\u6302\u5728\u8FD9\u5F20\u5361\u4E0B\u9762\uFF0C\u770B\u677F\u7684\u7236\u5B50\u5173\u7CFB\u5C31\u662F\u8FD9\u6B21\u4EFB\u52A1\u7684\u7ED3\u6784\u3002",
              // The parent carries the WHOLE task, not a copy of one subtask: an
              // empty prompt would make it a title-only stub with no context, and a
              // copy of the child prompt would make it a duplicate card.
              prompt: buildTaskCore({ taskKey, title, product, goal }),
              tags: [{ name: BOSS_TAG }]
            });
            if (parent.ok) {
              parentCardId = parent.cardId;
              parentCreated = true;
            } else if (parent.warning !== void 0) warnings.push(parent.warning);
          }
          const child = await deps.board().createCard(exec, {
            title: "[boss] " + product + ": " + goalHead(goal),
            description: "\u7531 dsh-boss-agent \u6D3E\u53D1\u7684\u5B50\u4EFB\u52A1 " + subtaskId + "\uFF1B\u4F1A\u8BDD\u89C1\u8D26\u672C\uFF0C\u5DE5\u4F5C\u533A " + workspacePath,
            prompt,
            ...parentCardId === void 0 ? {} : { parentId: parentCardId },
            ...workspaceId === void 0 ? {} : { workspaceId },
            ...route === void 0 ? {} : { model: route.provider + "/" + route.model },
            tags: [
              { name: BOSS_TAG },
              ...parentCardId === void 0 ? [] : [{ name: parentTag(parentCardId) }]
            ]
          });
          if (child.ok) {
            cardId = child.cardId;
            const tag = await projectSubtask(deps, exec, { cardId }, "running");
            if (tag !== void 0) warnings.push(tag);
            if (parentCardId !== void 0) {
              const parentTag2 = await projectParent(deps, exec, await readLedgerSerialized(deps.ledgerPath()), taskKey);
              if (parentTag2 !== void 0) warnings.push(parentTag2);
            }
          } else if (child.warning !== void 0) warnings.push(child.warning);
          if (parentCardId !== void 0) {
            await updateLedger(deps.ledgerPath(), (ledger) => {
              const existing = ledger.tasks?.[taskKey];
              ledger.tasks = ledger.tasks ?? {};
              ledger.tasks[taskKey] = {
                taskKey,
                title: existing?.title ?? (taskTitle !== "" ? taskTitle : "[boss] " + product + ": " + goalHead(goal, 40) + "\uFF08\u6574\u4F53\u4EFB\u52A1\uFF09"),
                goal: existing?.goal ?? goal,
                product: existing?.product ?? product,
                parentCardId,
                createdAt: existing?.createdAt ?? now,
                updatedAt: Date.now(),
                subtaskIds: existing?.subtaskIds ?? []
              };
            });
          }
        });
      }
      const finishOnBoard = async (reason) => {
        const run2 = cardId === void 0 ? { ok: false, warning: "fallback-without-card: the task board refused to create the subtask card, so there is nothing to execute" } : await deps.board().runCard(exec, cardId);
        if (run2.warning !== void 0) warnings.push(run2.warning);
        const record2 = {
          product,
          goal,
          workspacePath,
          workspaceId: workspaceId ?? "",
          branch,
          sessionId: "",
          state: run2.ok ? "running" : "blocked",
          createdAt: now,
          lastActivityAt: now,
          baseline,
          result: run2.ok ? {} : { reason: run2.warning ?? "the board refused to run the card" },
          prompt,
          taskKey,
          mode: "board-fallback",
          ...parentCardId === void 0 ? {} : { parentCardId },
          ...cardId === void 0 ? {} : { cardId },
          ...boundary.length === 0 ? {} : { boundary },
          ...warnings.length === 0 ? {} : { warnings }
        };
        await updateLedger(deps.ledgerPath(), (ledger) => {
          ledger.subtasks[subtaskId] = record2;
          const existing = ledger.tasks?.[taskKey];
          ledger.tasks = ledger.tasks ?? {};
          ledger.tasks[taskKey] = {
            taskKey,
            title: existing?.title ?? (taskTitle !== "" ? taskTitle : "[boss] " + product + ": " + goalHead(goal, 40) + "\uFF08\u6574\u4F53\u4EFB\u52A1\uFF09"),
            goal: existing?.goal ?? goal,
            product: existing?.product ?? product,
            ...parentCardId === void 0 ? existing?.parentCardId === void 0 ? {} : { parentCardId: existing.parentCardId } : { parentCardId },
            createdAt: existing?.createdAt ?? now,
            updatedAt: now,
            subtaskIds: [...existing?.subtaskIds ?? [], subtaskId]
          };
        });
        void appendAudit(deps.auditDir(), "dispatch", {
          subtaskId,
          taskKey,
          product,
          workspacePath,
          cardId,
          actor: "boss-agent",
          mode: "board-fallback",
          detail: { reason, boardRun: run2.ok, warnings }
        });
        if (reason !== "configured fallback=board") warnings.unshift("board-fallback: " + reason);
        if (reason !== "configured fallback=board") {
          void appendAudit(deps.auditDir(), "fallback", {
            product,
            workspacePath,
            actor: "boss-agent",
            mode: "board-fallback",
            detail: { reason }
          });
        }
        return json({
          ok: run2.ok,
          mode: "board-fallback",
          subtaskId,
          sessionId: "",
          workspaceId: workspaceId ?? "",
          workspacePath,
          branch,
          baseline: { dirtyFiles: baseline.dirtyFiles, digest: baseline.digest, sample: baseline.sample },
          taskKey,
          ...parentCardId === void 0 ? {} : { parentCardId },
          ...cardId === void 0 ? {} : { cardId },
          ...warnings.length === 0 ? {} : { warning: warnings.join(" | ") },
          note: run2.ok ? "The task board executes this card with its own cascade. No session was created by dsh-boss-agent; read it with boss_status/boss_collect, which read the card." : "The card exists but the board refused to run it; see warning."
        });
      };
      if (boardMode) {
        return await finishOnBoard(autoFallback ? "gateway-unavailable: " + (gatewayReason ?? "the gateway service is not available") : "configured fallback=board");
      }
      const presetId = readSwitch(config, "presets") ? deps.presetIds()?.worker : void 0;
      let sessionId;
      let effectiveWorkspaceId = workspaceId;
      const create = async (withPreset) => effectiveWorkspaceId === void 0 ? await gateway.createSession({ cwd: workspacePath, ...withPreset && presetId !== void 0 ? { agentPreset: presetId } : {} }) : await gateway.createSession({ workspaceId: effectiveWorkspaceId, ...withPreset && presetId !== void 0 ? { agentPreset: presetId } : {} });
      let presetUsed = presetId !== void 0;
      try {
        sessionId = await create(true);
      } catch (error) {
        let retryError;
        let retried = false;
        try {
          if (presetId === void 0) throw error;
          sessionId = await create(false);
          retried = true;
          presetUsed = false;
          warnings.push('agent-preset-unavailable: session/create refused preset "' + presetId + '" (' + messageOf5(error) + "); the child runs on the deployment default, so it MAY see boss_* tools.");
        } catch (caught) {
          retryError = caught;
        }
        if (!retried) {
          if (isGatewayUnavailable(error) || isGatewayUnavailable(retryError)) {
            return await finishOnBoard("gateway-unavailable-at-create: " + messageOf5(isGatewayUnavailable(error) ? error : retryError));
          }
          if (effectiveWorkspaceId === void 0) {
            const reason = messageOf5(presetId === void 0 ? error : retryError);
            if (cardId !== void 0) {
              await deps.board().recordOutcome(exec, cardId, "failed", "dispatch failed before a session existed: " + reason);
            }
            return refused("session-create-failed", reason, { workspacePath, ...cardId === void 0 ? {} : { cardId } });
          }
          warnings.push("workspace-attach-failed: session/create with workspaceId " + effectiveWorkspaceId + " failed (" + messageOf5(retryError) + "); created with cwd instead, so the session is NOT listed under a workspace.");
          const lost = effectiveWorkspaceId;
          effectiveWorkspaceId = void 0;
          try {
            sessionId = await gateway.createSession({ cwd: workspacePath });
          } catch (lastError) {
            return refused("session-create-failed", messageOf5(lastError), { workspacePath, workspaceId: lost, ...cardId === void 0 ? {} : { cardId } });
          }
        }
      }
      await gateway.renameSession(sessionId, sessionTitle(product, goal)).catch(() => void 0);
      const record = {
        product,
        goal,
        workspacePath,
        workspaceId: effectiveWorkspaceId ?? "",
        branch,
        sessionId,
        state: "running",
        createdAt: now,
        lastActivityAt: now,
        baseline,
        result: {},
        prompt,
        taskKey,
        mode: "session",
        ...parentCardId === void 0 ? {} : { parentCardId },
        ...cardId === void 0 ? {} : { cardId },
        ...boundary.length === 0 ? {} : { boundary },
        ...presetUsed ? { agentPreset: presetId } : {},
        ...warnings.length === 0 ? {} : { warnings }
      };
      await updateLedger(deps.ledgerPath(), (ledger) => {
        ledger.subtasks[subtaskId] = record;
        const existing = ledger.tasks?.[taskKey];
        ledger.tasks = ledger.tasks ?? {};
        ledger.tasks[taskKey] = {
          taskKey,
          title: existing?.title ?? (taskTitle !== "" ? taskTitle : "[boss] " + product + ": " + goalHead(goal, 40) + "\uFF08\u6574\u4F53\u4EFB\u52A1\uFF09"),
          goal: existing?.goal ?? goal,
          product: existing?.product ?? product,
          ...parentCardId === void 0 ? existing?.parentCardId === void 0 ? {} : { parentCardId: existing.parentCardId } : { parentCardId },
          createdAt: existing?.createdAt ?? now,
          updatedAt: now,
          subtaskIds: [...existing?.subtaskIds ?? [], subtaskId]
        };
      });
      try {
        if (route !== void 0) {
          await gateway.selectModel(sessionId, route).catch((error) => {
            console.warn("[dsh-boss-agent] session/selectModel failed for " + sessionId + "; the session keeps its default route:", error);
          });
        }
        await gateway.prompt(sessionId, prompt);
      } catch (error) {
        const reason = messageOf5(error);
        await updateLedger(deps.ledgerPath(), (ledger) => {
          const existing = ledger.subtasks[subtaskId];
          if (existing !== void 0) {
            existing.state = "failed";
            existing.result = { reason };
          }
        });
        const settled = await settleCard(deps, exec, subtaskId, record, "failed", "the task book could not be queued: " + reason);
        if (settled.warning !== void 0) warnings.push(settled.warning);
        return refused("prompt-failed", reason, { subtaskId, sessionId, workspacePath, workspaceId: effectiveWorkspaceId ?? "", warning: warnings.join(" | ") });
      }
      void appendAudit(deps.auditDir(), "dispatch", {
        subtaskId,
        taskKey,
        product,
        workspacePath,
        sessionId,
        ...cardId === void 0 ? {} : { cardId },
        actor: "boss-agent",
        mode: "session",
        detail: { agentPreset: presetUsed ? presetId : void 0, branch, warnings }
      });
      return json({
        ok: true,
        mode: "session",
        subtaskId,
        sessionId,
        workspaceId: effectiveWorkspaceId ?? "",
        workspacePath,
        branch,
        baseline: { dirtyFiles: baseline.dirtyFiles, digest: baseline.digest, sample: baseline.sample },
        taskKey,
        ...parentCardId === void 0 ? {} : { parentCardId },
        ...parentCardId === void 0 ? {} : { parentCardReused: !parentCreated },
        ...cardId === void 0 ? {} : { cardId },
        ...presetUsed ? { agentPreset: presetId } : {},
        ...route === void 0 ? {} : { model: route },
        ...warnings.length === 0 ? {} : { warning: warnings.join(" | ") },
        note: "The child session runs asynchronously. Read it with boss_status, its structured report with boss_collect, and end it with boss_close."
      });
    }
  });
}
function buildStatusTool(deps) {
  return defineTool({
    name: "boss_status",
    description: [
      "Report every dispatched subtask, or one of them, with its state, the tail of its LATEST output (about 2000 characters), and any boundary or branch warning that has appeared since dispatch.",
      "The state is refreshed from the child session on every call: a closed turn moves a running subtask to done, and a running subtask whose newest event is older than stallMinutes moves to stalled.",
      "Read-only apart from that refresh. Use boss_collect for the structured report and boss_close to end a subtask."
    ].join(" "),
    parameters: {
      subtaskId: { type: "string", description: "One subtask id, the ledger key boss_dispatch returned. Omitted: every subtask." }
    },
    output: {
      schema: { type: "json" },
      render: renderJson
    },
    async execute(args, exec) {
      const wanted = typeof args.subtaskId === "string" ? args.subtaskId.trim() : "";
      const refresh = await refreshLedger(deps, exec);
      const ledger = refresh.ledger;
      const ids = wanted === "" ? Object.keys(ledger.subtasks) : [wanted];
      if (wanted !== "" && ledger.subtasks[wanted] === void 0) {
        return refused("subtask-not-found", "no subtask with id " + wanted);
      }
      const stallMinutes = readStallMinutes(deps.config());
      const gateway = deps.gateway();
      const rows = [];
      const refreshed = [];
      for (const id of ids) {
        const record = ledger.subtasks[id];
        if (record === void 0) continue;
        let lastOutput = "";
        let note;
        let events = [];
        if (record.mode === "board-fallback") {
          const facts = await cardFacts(deps.board(), exec, record);
          if (facts.state !== void 0 && facts.state !== record.state) {
            refreshed.push({ id, fromState: record.state, state: facts.state, lastActivityAt: record.lastActivityAt });
          }
          const verification2 = await verifySubtask(deps, id, record).catch(() => ({ warnings: ["verification-failed"] }));
          rows.push({
            ...subtaskView(id, record),
            mode: "board-fallback",
            state: facts.state ?? record.state,
            cardStatus: facts.cardStatus ?? null,
            executions: facts.executions ?? [],
            lastOutput: "",
            note: facts.ok ? "board-driven card: the board executes it with its own session, so there is no output here" : facts.note ?? "card unreadable",
            ...verification2.boundary === void 0 ? {} : { boundary: verification2.boundary },
            ...verification2.branch === void 0 ? {} : { branchCheck: verification2.branch },
            ...verification2.warnings.length === 0 ? {} : { warnings: verification2.warnings }
          });
          continue;
        }
        try {
          events = await gateway.recentEvents(record.sessionId);
          const text = await gateway.lastAssistantText(record.sessionId).catch(() => "");
          lastOutput = text.length <= OUTPUT_TAIL_CHARS ? text : text.slice(-OUTPUT_TAIL_CHARS);
        } catch (error) {
          note = "session read failed: " + messageOf5(error);
        }
        const owned = record.yielded === void 0 && record.state !== "waiting_answer" && record.closed === void 0;
        const derived = owned ? deriveState(record, events, stallMinutes, Date.now()) : { state: record.state, lastActivityAt: record.lastActivityAt };
        if (derived.state !== record.state || derived.lastActivityAt !== record.lastActivityAt) {
          refreshed.push({ id, fromState: record.state, state: derived.state, lastActivityAt: derived.lastActivityAt });
        }
        const questions = openQuestions(record).map((question) => questionView(id, record, question, Date.now()));
        const verification = await verifySubtask(deps, id, record).catch((error) => ({
          warnings: ["verification-failed: " + messageOf5(error)]
        }));
        rows.push({
          ...subtaskView(id, record),
          state: derived.state,
          lastActivityAt: derived.lastActivityAt,
          lastOutput,
          ...questions.length === 0 ? {} : { questions },
          ...questions.length === 0 ? {} : { waitingOnAnswer: true },
          ...verification.boundary === void 0 ? {} : { boundary: verification.boundary },
          ...verification.branch === void 0 ? {} : { branchCheck: verification.branch },
          ...verification.warnings.length === 0 ? {} : { warnings: verification.warnings },
          ...note === void 0 ? {} : { note }
        });
      }
      if (refreshed.length > 0) {
        await updateLedger(deps.ledgerPath(), (current) => {
          for (const entry of refreshed) {
            const target = current.subtasks[entry.id];
            if (target === void 0 || target.state !== entry.fromState) continue;
            target.state = entry.state;
            target.lastActivityAt = entry.lastActivityAt;
          }
        });
      }
      return json({
        ok: true,
        health: await healthSummary(deps, refresh.ledger),
        count: rows.length,
        subtasks: rows,
        ...refresh.flipped.length === 0 ? {} : { waitingExpired: refresh.flipped },
        ...refresh.yielded.length === 0 ? {} : { yielded: refresh.yielded },
        ...refresh.notes.length === 0 ? {} : { notes: refresh.notes }
      });
    }
  });
}
function buildCollectTool(deps) {
  return defineTool({
    name: "boss_collect",
    description: [
      "Collect the structured report of one subtask: the LAST reply of its child session is scanned for a fenced JSON code block, which becomes the report.",
      "Also diffs the workspace against its dispatch-time baseline and reports boundary violations (new changes outside the declared boundary) and a branch mismatch, both as explicit warnings and never as a silent success.",
      "A workspace that was already dirty at dispatch time is never a failure; only the increment is judged.",
      "Settles the subtask card on the task board through record-external-outcome exactly once (succeeded when a report parsed, failed otherwise).",
      'Returns { state:"failed", reason:"no structured report" } when that last reply carries no parseable JSON block. Read its raw words with boss_status instead.'
    ].join(" "),
    parameters: {
      subtaskId: { type: "string", required: true, description: "The subtask to collect, as returned by boss_dispatch." }
    },
    output: {
      schema: { type: "json" },
      render: renderJson
    },
    async execute(args, exec) {
      const subtaskId = String(args.subtaskId ?? "").trim();
      if (subtaskId === "") return refused("invalid-argument", "subtaskId must not be empty");
      const refresh = await refreshLedger(deps, exec);
      const record = refresh.ledger.subtasks[subtaskId];
      if (record === void 0) return refused("subtask-not-found", "no subtask with id " + subtaskId);
      if (record.yielded !== void 0) {
        return json({
          state: "yielded",
          subtaskId,
          sessionId: record.sessionId,
          yielded: record.yielded,
          note: "another party executed this subtask card, so the boss agent stands down and does not settle it"
        });
      }
      if (record.state === "failed" && typeof record.result?.reason === "string") {
        return json({
          state: "failed",
          subtaskId,
          sessionId: record.sessionId,
          reason: record.result.reason,
          decidedBy: "liveness",
          report: record.result,
          note: "the boss watchdog decided this subtask before it was collected; the reason above is that decision"
        });
      }
      if (record.mode === "board-fallback") {
        const facts = await cardFacts(deps.board(), exec, record);
        const verification2 = await verifySubtask(deps, subtaskId, record);
        void appendAudit(deps.auditDir(), "collect", {
          subtaskId,
          ...record.taskKey === void 0 ? {} : { taskKey: record.taskKey },
          product: record.product,
          workspacePath: record.workspacePath,
          ...record.cardId === void 0 ? {} : { cardId: record.cardId },
          actor: "boss-agent",
          mode: "board-fallback",
          detail: { cardStatus: facts.cardStatus ?? null }
        });
        return json({
          state: facts.state === "done" ? "done" : facts.state === "failed" ? "failed" : "running",
          mode: "board-fallback",
          subtaskId,
          cardStatus: facts.cardStatus ?? null,
          executions: facts.executions ?? [],
          note: "board-driven card: there is no boss-driven session and no structured report here; the board holds the run record",
          ...facts.note === void 0 ? {} : { cardNote: facts.note },
          ...verification2.boundary === void 0 ? {} : { boundary: verification2.boundary },
          ...verification2.branch === void 0 ? {} : { branchCheck: verification2.branch },
          ...verification2.warnings.length === 0 ? {} : { warnings: verification2.warnings }
        });
      }
      let text = "";
      try {
        text = await deps.gateway().lastAssistantText(record.sessionId);
      } catch (error) {
        const stored2 = Object.keys(record.result ?? {}).length > 0;
        if (!stored2) return refused("session-read-failed", messageOf5(error), { subtaskId, sessionId: record.sessionId });
      }
      const verification = await verifySubtask(deps, subtaskId, record);
      const stored = Object.keys(record.result ?? {}).length > 0 ? record.result : void 0;
      const report = stored ?? parseReport(text);
      if (report === void 0) {
        const settled2 = await settleCard(deps, exec, subtaskId, record, "failed", "collected without a structured report (the worker never called boss_report and its last reply carries no JSON block)");
        await updateLedger(deps.ledgerPath(), (current) => {
          const target = current.subtasks[subtaskId];
          if (target !== void 0) target.state = "failed";
        });
        return json({
          state: "failed",
          reason: "no structured report",
          subtaskId,
          sessionId: record.sessionId,
          ...verification.boundary === void 0 ? {} : { boundary: verification.boundary },
          ...verification.branch === void 0 ? {} : { branchCheck: verification.branch },
          warnings: [
            ...verification.warnings,
            ...settled2.warning === void 0 ? [] : [settled2.warning],
            ...text.trim() === "" ? ["no-output: the child session has produced no assistant message yet"] : []
          ]
        });
      }
      const settled = await settleCard(deps, exec, subtaskId, record, "succeeded", String(report.summary ?? "").slice(0, 400));
      await updateLedger(deps.ledgerPath(), (current) => {
        const target = current.subtasks[subtaskId];
        if (target === void 0) return;
        target.result = report;
        target.state = "done";
        target.lastActivityAt = Date.now();
        if (settled.settled) target.settled = { at: Date.now(), outcome: "succeeded", ...record.cardId === void 0 ? {} : { cardId: record.cardId } };
      });
      return json({
        state: "done",
        subtaskId,
        sessionId: record.sessionId,
        report,
        // A result already in the ledger came from boss_report or from an earlier
        // collect; the record says which, and a pre-M2 record says neither.
        reportSource: stored === void 0 ? "reply-json-block" : record.reportChannel ?? "ledger",
        ...verification.boundary === void 0 ? {} : { boundary: verification.boundary },
        ...verification.branch === void 0 ? {} : { branchCheck: verification.branch },
        ...verification.warnings.length === 0 ? {} : { warnings: verification.warnings },
        ...settled.warning === void 0 ? {} : { boardWarning: settled.warning }
      });
    }
  });
}
function buildCloseTool(deps) {
  return defineTool({
    name: "boss_close",
    description: [
      "End and reclaim one subtask: cancel its session ACTIVE turn (session/cancel), optionally archive the session (workspace/archiveSession with stopActivity), settle its card through record-external-outcome, and mark the ledger terminal so nothing polls it again.",
      "Returns exactly what happened: did.turnCancelled is true only when the session controller accepted the cancellation, and the archive result is reported separately. This tool never claims a session was killed.",
      "archive=true hides the session from the workspace surfaces and requests a stop of its turn, descendants, jobs and schedules; archive=false leaves it listed and only stops the turn."
    ].join(" "),
    parameters: {
      subtaskId: { type: "string", required: true, description: "The subtask to close, as returned by boss_dispatch." },
      archive: { type: "boolean", description: "Also archive the child session (default false)." }
    },
    output: {
      schema: { type: "json" },
      render: renderJson
    },
    async execute(args, exec) {
      const subtaskId = String(args.subtaskId ?? "").trim();
      if (subtaskId === "") return refused("invalid-argument", "subtaskId must not be empty");
      const archiveWanted = args.archive === true;
      const ledger = await readLedgerSerialized(deps.ledgerPath());
      const record = ledger.subtasks[subtaskId];
      if (record === void 0) return refused("subtask-not-found", "no subtask with id " + subtaskId);
      const warnings = [];
      if (record.mode === "board-fallback") {
        const facts = await cardFacts(deps.board(), exec, record);
        const closed2 = {
          at: Date.now(),
          cancelled: false,
          archived: false,
          reason: "board-fallback: dsh-boss-agent owns no session for this card, so nothing was cancelled and nothing was archived"
        };
        if (archiveWanted) warnings.push("archive-skipped: the fallback channel has no session of ours to archive; the board owns it");
        await updateLedger(deps.ledgerPath(), (current2) => {
          const target = current2.subtasks[subtaskId];
          if (target === void 0) return;
          target.closed = closed2;
          target.lastActivityAt = closed2.at;
          if (facts.state !== void 0) target.state = facts.state;
        });
        void appendAudit(deps.auditDir(), "close", {
          subtaskId,
          ...record.taskKey === void 0 ? {} : { taskKey: record.taskKey },
          product: record.product,
          workspacePath: record.workspacePath,
          ...record.cardId === void 0 ? {} : { cardId: record.cardId },
          actor: "boss-agent",
          mode: "board-fallback",
          detail: { cardStatus: facts.cardStatus ?? null, warnings }
        });
        return json({
          ok: true,
          mode: "board-fallback",
          subtaskId,
          sessionId: "",
          state: facts.state ?? record.state,
          cardStatus: facts.cardStatus ?? null,
          did: { turnCancelled: false, sessionArchived: false, cardSettled: false, stoppedPolling: true },
          ...record.cardId === void 0 ? {} : { cardId: record.cardId },
          ...warnings.length === 0 ? {} : { warnings },
          note: "board-driven card: this plugin only stopped tracking it; the board still owns the run and its terminal state."
        });
      }
      const gateway = deps.gateway();
      let cancelled = false;
      try {
        cancelled = await gateway.cancelTurn(record.sessionId);
        if (!cancelled) warnings.push("cancel-refused: the session controller did not accept the cancellation of " + record.sessionId);
      } catch (error) {
        warnings.push("cancel-failed: session/cancel threw for " + record.sessionId + ": " + messageOf5(error));
      }
      let archived = false;
      if (archiveWanted) {
        try {
          const archivedIds = await gateway.archiveSession(record.sessionId, true);
          archived = archivedIds.includes(record.sessionId);
          if (!archived) warnings.push("archive-not-confirmed: workspace/archiveSession returned " + JSON.stringify(archivedIds) + ", which does not list " + record.sessionId);
        } catch (error) {
          warnings.push("archive-failed: workspace/archiveSession threw for " + record.sessionId + ": " + messageOf5(error) + " (the turn cancellation above still stands)");
        }
      }
      const refresh = await refreshLedger(deps, exec);
      const current = refresh.ledger.subtasks[subtaskId] ?? record;
      const hasReport = current.result !== void 0 && Object.keys(current.result).length > 0;
      const outcome = hasReport ? "succeeded" : "failed";
      const settled = current.yielded === void 0 ? await settleCard(deps, exec, subtaskId, current, outcome, hasReport ? "closed by boss-agent after a structured report" : "closed by boss-agent without a structured report") : { settled: false, warning: "yield-skipped-settle: card " + (current.cardId ?? "") + " was taken over by " + current.yielded.by + ", so it was NOT settled; only this plugin's own session was stopped" };
      if (settled.warning !== void 0) warnings.push(settled.warning);
      const closed = {
        at: Date.now(),
        cancelled,
        archived,
        ...warnings.length === 0 ? {} : { reason: warnings.join(" | ") }
      };
      await updateLedger(deps.ledgerPath(), (current2) => {
        const target = current2.subtasks[subtaskId];
        if (target === void 0) return;
        target.closed = closed;
        target.state = target.yielded === void 0 ? hasReport ? "done" : "failed" : "yielded";
        target.lastActivityAt = closed.at;
        if (settled.settled) target.settled = { at: closed.at, outcome, ...record.cardId === void 0 ? {} : { cardId: record.cardId } };
      });
      void appendAudit(deps.auditDir(), "close", {
        subtaskId,
        ...record.taskKey === void 0 ? {} : { taskKey: record.taskKey },
        product: record.product,
        workspacePath: record.workspacePath,
        sessionId: record.sessionId,
        ...record.cardId === void 0 ? {} : { cardId: record.cardId },
        actor: "boss-agent",
        mode: record.mode ?? "session",
        detail: { cancelled, archived, cardSettled: settled.settled, warnings }
      });
      return json({
        ok: true,
        subtaskId,
        sessionId: record.sessionId,
        state: hasReport ? "done" : "failed",
        did: {
          turnCancelled: cancelled,
          sessionArchived: archived,
          cardSettled: settled.settled,
          stoppedPolling: true
        },
        ...record.cardId === void 0 ? {} : { cardId: record.cardId },
        ...warnings.length === 0 ? {} : { warnings },
        note: cancelled ? "The active turn was cancelled. The session itself still exists" + (archived ? " but is archived (hidden from the workspace surfaces)." : " and is still listed.") : "The turn was NOT confirmed cancelled, so treat the child as possibly still running."
      });
    }
  });
}
var VERDICT_RULE = '\u6536\u5C3E\u5224\u5B9A\u89C4\u5219\uFF1AreadyToClose \u4E3A true \u5F53\u4E14\u4EC5\u5F53\u8BE5\u4EFB\u52A1\u4E0B\u6CA1\u6709\u4EFB\u4F55\u5B50\u4EFB\u52A1\u5904\u4E8E running / queued / waiting_answer / stalled \u4E4B\u4E00\u3002   \xB7 done\u3001failed\u3001blocked\u3001yielded \u90FD\u7B97"\u5DF2\u7ED3\u675F"\uFF0C\u4E0D\u963B\u6B62\u6536\u5C3E\uFF1Afailed/blocked \u662F\u8981\u6C47\u62A5\u7684\u7ED3\u8BBA\uFF08\u5FC5\u987B\u8FDE\u540C\u539F\u56E0\u5217\u51FA\uFF09\uFF0Cyielded \u8868\u793A\u5DF2\u88AB\u7B2C\u4E09\u65B9\u63A5\u7BA1\u3001\u4E0D\u518D\u7531 boss \u9A71\u52A8\u3002   \xB7 waiting_answer \u963B\u6B62\u6536\u5C3E\uFF1A\u8FD8\u6709\u95EE\u9898\u6CA1\u7B54\u5B8C\uFF0C\u5148 boss_answer\u3002   \xB7 stalled \u963B\u6B62\u6536\u5C3E\uFF1A\u901A\u5E38\u662F\u7B49\u5F85\u8D85\u65F6\u6216\u957F\u65F6\u95F4\u65E0\u6D3B\u52A8\uFF0C\u5148 boss_answer \u6216 boss_close \u5904\u7406\u3002   \xB7 running / queued \u963B\u6B62\u6536\u5C3E\uFF1A\u8FD8\u5728\u52A8\u3002   \u4E00\u53E5\u8BDD\u5224\u8BCD\uFF1A\u53EF\u4EE5\u6536\u5C3E = \u5168\u90E8\u5B50\u4EFB\u52A1\u90FD\u5DF2\u7ED3\u675F\uFF08\u542B\u5931\u8D25\u4E0E\u8BA9\u4F4D\uFF09\uFF1B\u8FD8\u4E0D\u80FD\u6536\u5C3E = \u8FD8\u6709 N \u9879\u5728\u8FDB\u884C / \u5F85\u7B54 / \u505C\u6EDE\u3002';
function buildAnswerTool(deps) {
  return defineTool({
    name: "boss_answer",
    description: [
      "Answer one question a worker raised through boss_ask_parent, and put that subtask back to running.",
      "The answer is delivered into the SAME child session as a user message, so the worker continues from where it stopped instead of restarting.",
      "Omit questionId to answer the oldest open question of that subtask. Read the open ones with boss_inbox first.",
      "Refuses with no-open-question when there is nothing to answer, and never answers a subtask another party took over."
    ].join(" "),
    parameters: {
      subtaskId: { type: "string", required: true, description: "The waiting subtask." },
      answer: { type: "string", required: true, description: "The decision, in words the worker can act on." },
      questionId: { type: "string", description: "One specific open question. Omitted: the oldest open one." }
    },
    output: { schema: { type: "json" }, render: renderJson },
    async execute(args, exec) {
      const subtaskId = String(args.subtaskId ?? "").trim();
      const answer = String(args.answer ?? "").trim();
      const questionId = typeof args.questionId === "string" ? args.questionId.trim() : "";
      if (subtaskId === "") return refused("invalid-argument", "subtaskId must not be empty");
      if (answer === "") return refused("invalid-argument", "answer must not be empty");
      const refresh = await refreshLedger(deps, exec);
      const record = refresh.ledger.subtasks[subtaskId];
      if (record === void 0) return refused("subtask-not-found", "no subtask with id " + subtaskId);
      if (record.yielded !== void 0) {
        return refused("yielded", "subtask " + subtaskId + " was taken over by " + record.yielded.by + "; the boss agent does not answer for it", { yielded: record.yielded });
      }
      const open = openQuestions(record);
      const target = questionId === "" ? open[0] : open.find((question) => question.id === questionId);
      if (target === void 0) {
        return refused("no-open-question", questionId === "" ? "subtask " + subtaskId + " has no open question" : "no open question " + questionId + " on subtask " + subtaskId, {
          openQuestions: open.map((question) => ({ questionId: question.id, question: question.text }))
        });
      }
      const message = [
        "\u3010boss \u7B54\u590D\u3011\u95EE\u9898 " + target.id,
        "\u95EE\u9898\uFF1A" + target.text,
        "",
        "\u7B54\u590D\uFF1A" + answer,
        "",
        "\uFF08\u6765\u81EA dsh-boss-agent\uFF1A\u7EE7\u7EED\u4F60\u7684\u4EFB\u52A1\uFF1B\u5B8C\u6210\u540E\u7528 boss_report \u4EA4\u56DE\u7ED3\u8BBA\u3002\uFF09"
      ].join("\n");
      try {
        await deps.gateway().prompt(record.sessionId, message);
      } catch (error) {
        return refused("deliver-failed", messageOf5(error), { subtaskId, questionId: target.id, sessionId: record.sessionId });
      }
      const now = Date.now();
      await updateLedger(deps.ledgerPath(), (current) => {
        const record2 = current.subtasks[subtaskId];
        if (record2 === void 0) return;
        const question = (record2.questions ?? []).find((item) => item.id === target.id);
        if (question !== void 0) {
          question.state = "answered";
          question.answeredAt = now;
          question.answer = answer;
        }
        record2.state = "running";
        record2.lastActivityAt = now;
        record2.lastNudgeAt = now;
      });
      void appendAudit(deps.auditDir(), "answer", {
        subtaskId,
        ...record.taskKey === void 0 ? {} : { taskKey: record.taskKey },
        product: record.product,
        workspacePath: record.workspacePath,
        sessionId: record.sessionId,
        ...record.cardId === void 0 ? {} : { cardId: record.cardId },
        actor: "boss-agent",
        detail: { questionId: target.id, question: target.text, answer }
      });
      return json({
        ok: true,
        subtaskId,
        questionId: target.id,
        delivered: true,
        sessionId: record.sessionId,
        state: "running",
        note: "The answer is a user message in the child session; the worker continues from there."
      });
    }
  });
}
function buildInboxTool(deps) {
  return defineTool({
    name: "boss_inbox",
    description: [
      "List every question workers are still waiting on, grouped by boss task, so the boss can batch them into ONE question to the human.",
      "Each row: questionId, subtaskId, product, workspace, the question, its options, how long it has waited, and the subtask state.",
      "Only subtasks that are waiting on an answer appear here (waiting_answer or stalled); a subtask that already reported is not waiting.",
      "Read-only apart from the waiting-window refresh (a subtask past waitingMinutes turns stalled and keeps its question)."
    ].join(" "),
    parameters: {
      taskKey: { type: "string", description: "Only questions of this boss task. Omitted: every task." }
    },
    output: { schema: { type: "json" }, render: renderJson },
    async execute(args, exec) {
      const wanted = typeof args.taskKey === "string" ? args.taskKey.trim() : "";
      const refresh = await refreshLedger(deps, exec);
      const now = Date.now();
      const groups = /* @__PURE__ */ new Map();
      const settledOpen = [];
      let total = 0;
      for (const [subtaskId, record] of Object.entries(refresh.ledger.subtasks ?? {})) {
        if (record === void 0) continue;
        const open = openQuestions(record);
        if (open.length === 0) continue;
        const key = record.taskKey ?? "";
        if (wanted !== "" && key !== wanted) continue;
        const waiting = record.state === "waiting_answer" || record.state === "stalled";
        if (!waiting) {
          for (const question of open) {
            settledOpen.push({
              ...questionView(subtaskId, record, question, now),
              subtaskState: record.state,
              blocksScheduling: false
            });
          }
          continue;
        }
        const task = key === "" ? void 0 : refresh.ledger.tasks?.[key];
        const group = groups.get(key) ?? {
          taskKey: key === "" ? "(no taskKey)" : key,
          ...task?.parentCardId === void 0 ? {} : { parentCardId: task.parentCardId },
          questions: []
        };
        for (const question of open) {
          group.questions.push(questionView(subtaskId, record, question, now));
          total += 1;
        }
        groups.set(key, group);
      }
      const settledOpenCount = settledOpen.length;
      return json({
        ok: true,
        count: total,
        waitingSubtasks: total,
        groups: [...groups.values()],
        settledOpen,
        settledOpenCount,
        ...refresh.flipped.length === 0 ? {} : { waitingExpired: refresh.flipped },
        note: [
          total === 0 ? "no subtask is waiting on an answer" : "batch these into one message to the human, then answer each with boss_answer",
          settledOpenCount === 0 ? "" : "; " + settledOpenCount + " more question(s) belong to subtasks that already reported (settledOpen): they do NOT block scheduling, but the worker asked and never got an answer \u2014 decide whether to answer them (boss_answer still works) or record why not"
        ].filter((part) => part !== "").join("")
      });
    }
  });
}
function buildSummaryTool(deps) {
  return defineTool({
    name: "boss_summary",
    description: [
      "Whole-task wrap-up view: the parent card, every subtask with its state, report summary, boundary violations, branch check and pending questions, the counts per state, and a readyToClose verdict.",
      "Verdict rule: readyToClose is true only when NO subtask is running / queued / waiting_answer / stalled. done, failed, blocked and yielded all count as settled and never block closing; failed and blocked are reported as failures with their reason, yielded is flagged as taken over by another party.",
      "Failures are listed separately, so one failed product never hides behind another product's success.",
      "Read-only apart from the waiting-window refresh and takeover detection."
    ].join(" "),
    parameters: {
      taskKey: { type: "string", required: true, description: "The boss task to summarise (the taskKey boss_dispatch returned)." }
    },
    output: { schema: { type: "json" }, render: renderJson },
    async execute(args, exec) {
      const taskKey = String(args.taskKey ?? "").trim();
      if (taskKey === "") return refused("invalid-argument", "taskKey must not be empty");
      const refresh = await refreshLedger(deps, exec);
      const ledger = refresh.ledger;
      const task = ledger.tasks?.[taskKey];
      const ids = task?.subtaskIds?.filter((id) => ledger.subtasks[id] !== void 0) ?? Object.entries(ledger.subtasks ?? {}).filter(([, record]) => record?.taskKey === taskKey).map(([id]) => id);
      if (ids.length === 0) {
        return refused("task-not-found", "no subtask belongs to boss task " + taskKey, { taskKey });
      }
      const counts = { done: 0, failed: 0, blocked: 0, stalled: 0, waiting_answer: 0, running: 0, queued: 0, yielded: 0 };
      const rows = [];
      const failures = [];
      const pending = [];
      const yielded = [];
      for (const id of ids) {
        const record = ledger.subtasks[id];
        if (record === void 0) continue;
        counts[record.state] = (counts[record.state] ?? 0) + 1;
        const verification = record.yielded === void 0 ? await verifySubtask(deps, id, record).catch(() => ({ warnings: ["verification-failed"] })) : { warnings: [] };
        const questions = openQuestions(record).map((question) => questionView(id, record, question, Date.now()));
        const report = record.result ?? {};
        const row = {
          subtaskId: id,
          product: record.product,
          workspacePath: record.workspacePath,
          workspaceId: record.workspaceId,
          state: record.state,
          title: record.goal.length > 80 ? record.goal.slice(0, 77) + "..." : record.goal,
          reportSummary: typeof report.summary === "string" ? report.summary : "",
          reportOpen: Array.isArray(report.open) ? report.open : [],
          boundary: verification.boundary === void 0 ? null : {
            checked: verification.boundary.checked,
            violations: verification.boundary.violations
          },
          branchCheck: verification.branch === void 0 ? null : verification.branch,
          questions,
          lastActivityAt: record.lastActivityAt,
          ...record.yielded === void 0 ? {} : { yielded: record.yielded },
          ...record.closed === void 0 ? {} : { closed: record.closed },
          ...verification.warnings.length === 0 ? {} : { warnings: verification.warnings }
        };
        rows.push(row);
        if (record.state === "failed" || record.state === "blocked") {
          const reason = typeof report.reason === "string" ? report.reason : record.state === "blocked" ? "dispatch was refused (no workspace was usable)" : "the subtask did not produce a structured report";
          failures.push({ subtaskId: id, product: record.product, state: record.state, reason, title: row.title });
        }
        if (record.state === "waiting_answer" || record.state === "stalled") {
          pending.push({ subtaskId: id, product: record.product, state: record.state, questions: questions.length });
        }
        if (record.state === "yielded") {
          yielded.push({ subtaskId: id, product: record.product, by: record.yielded?.by ?? "third-party" });
        }
      }
      const blocking = counts.running + counts.queued + counts.waiting_answer + counts.stalled;
      const readyToClose = blocking === 0;
      return json({
        ok: true,
        taskKey,
        ...task?.parentCardId === void 0 ? {} : { parentCardId: task.parentCardId },
        ...task?.title === void 0 ? {} : { taskTitle: task.title },
        counts,
        subtasks: rows,
        failures,
        pending,
        yielded,
        readyToClose,
        health: await healthSummary(deps, ledger),
        verdict: readyToClose ? "\u53EF\u4EE5\u6536\u5C3E\uFF1A\u5168\u90E8\u5B50\u4EFB\u52A1\u90FD\u5DF2\u7ED3\u675F\uFF08\u5931\u8D25\u9879\u4E0E\u8BA9\u4F4D\u9879\u5217\u5728\u4E0A\u9762\uFF09" : "\u8FD8\u4E0D\u80FD\u6536\u5C3E\uFF1A\u8FD8\u6709 " + blocking + " \u9879\u5728\u8FDB\u884C / \u5F85\u7B54 / \u505C\u6EDE",
        verdictRule: VERDICT_RULE,
        ...refresh.flipped.length === 0 ? {} : { waitingExpired: refresh.flipped },
        ...refresh.yielded.length === 0 ? {} : { newlyYielded: refresh.yielded }
      });
    }
  });
}
function buildFinishTool(deps) {
  return defineTool({
    name: "boss_finish",
    description: [
      "Close out a whole boss task: settles the PARENT card through the board external-outcome channel, using the same readyToClose rule boss_summary reports.",
      "Refuses with not-ready (and lists the blocking subtasks) while anything is running / queued / waiting_answer / stalled \u2014 it will not close a task that is still moving.",
      "The parent settles succeeded only when no subtask is failed or blocked; otherwise it settles failed and the failure digest goes into the recorded summary.",
      "Returns { ok, taskKey, outcome, counts, did:{ parentCardSettled, cardId }, failures[] }. Subtask cards are settled by boss_collect / boss_report, not here."
    ].join(" "),
    parameters: {
      taskKey: { type: "string", required: true, description: "The boss task to close (the taskKey boss_dispatch returned)." },
      summary: { type: "string", description: "What to record on the parent card. Omitted: a composed digest of counts and failures." }
    },
    output: { schema: { type: "json" }, render: renderJson },
    async execute(args, exec) {
      const taskKey = String(args.taskKey ?? "").trim();
      if (taskKey === "") return refused("invalid-argument", "taskKey must not be empty");
      const refresh = await refreshLedger(deps, exec);
      const ledger = refresh.ledger;
      const task = ledger.tasks?.[taskKey];
      const ids = task?.subtaskIds?.filter((id) => ledger.subtasks[id] !== void 0) ?? Object.entries(ledger.subtasks ?? {}).filter(([, record]) => record?.taskKey === taskKey).map(([id]) => id);
      if (ids.length === 0) return refused("task-not-found", "no subtask belongs to boss task " + taskKey, { taskKey });
      const counts = { done: 0, failed: 0, blocked: 0, stalled: 0, waiting_answer: 0, running: 0, queued: 0, yielded: 0 };
      const blocking = [];
      const failures = [];
      const BLOCKING = ["running", "queued", "waiting_answer", "stalled"];
      for (const id of ids) {
        const record = ledger.subtasks[id];
        if (record === void 0) continue;
        counts[record.state] = (counts[record.state] ?? 0) + 1;
        if (BLOCKING.includes(record.state)) blocking.push({ subtaskId: id, product: record.product, state: record.state });
        if (record.state === "failed" || record.state === "blocked") {
          const report = record.result ?? {};
          failures.push({
            subtaskId: id,
            product: record.product,
            state: record.state,
            reason: typeof report.reason === "string" ? report.reason : "no structured report"
          });
        }
      }
      if (blocking.length > 0) {
        return refused("not-ready", "this task still has " + blocking.length + " subtask(s) in progress or waiting: " + blocking.map((item) => item.product + "=" + item.state).join(", "), {
          taskKey,
          counts,
          blocking,
          hint: "answer or close each of them first (boss_answer / boss_close), then call boss_finish again"
        });
      }
      const outcome = failures.length === 0 ? "succeeded" : "failed";
      const composed = "boss task " + taskKey + ": " + ids.length + " \u4E2A\u5B50\u4EFB\u52A1\uFF0Cdone " + counts.done + " / failed " + counts.failed + " / blocked " + counts.blocked + " / yielded " + counts.yielded + (failures.length === 0 ? "" : "\uFF1B\u5931\u8D25\u9879\uFF1A" + failures.map((item) => item.product + "(" + item.reason + ")").join("; "));
      const summaryText = (typeof args.summary === "string" ? args.summary.trim() : "") !== "" ? String(args.summary).trim() : composed;
      let parentCardSettled = false;
      let boardWarning;
      const parentCardId = task?.parentCardId;
      if (readSwitch(deps.config(), "boardMirror") && parentCardId !== void 0 && parentCardId !== "") {
        const write = await deps.board().recordOutcome(exec, parentCardId, outcome, summaryText.slice(0, 400));
        parentCardSettled = write.ok;
        if (!write.ok) boardWarning = write.warning;
      } else {
        boardWarning = "no-parent-card: this task has no parent card (boardMirror off, or the card could not be created), so only the ledger records the finish";
      }
      await updateLedger(deps.ledgerPath(), (current) => {
        const target = current.tasks?.[taskKey];
        if (target === void 0) return;
        target.finished = { at: Date.now(), outcome, ...parentCardId === void 0 ? {} : { cardId: parentCardId }, summary: summaryText };
        target.updatedAt = Date.now();
      });
      const projection = await projectParent(deps, exec, ledger, taskKey).catch(() => void 0);
      if (projection !== void 0) boardWarning = boardWarning ?? projection;
      void appendAudit(deps.auditDir(), "finish", {
        taskKey,
        actor: "boss-agent",
        ...parentCardId === void 0 ? {} : { cardId: parentCardId },
        detail: { outcome, counts, failures, parentCardSettled, summary: summaryText }
      });
      return json({
        ok: true,
        taskKey,
        outcome,
        counts,
        did: { parentCardSettled, ...parentCardId === void 0 ? {} : { cardId: parentCardId } },
        failures,
        yielded: ids.filter((id) => ledger.subtasks[id]?.state === "yielded"),
        summary: summaryText,
        ...boardWarning === void 0 ? {} : { boardWarning },
        ...counts.done + counts.failed + counts.blocked + counts.yielded === ids.length ? {} : { note: "some subtasks were neither done nor failed; the counts above are the whole truth" }
      });
    }
  });
}
function buildWatchTool(deps) {
  return defineTool({
    name: "boss_watch",
    description: [
      "Long-poll one task (or one subtask) and return as soon as anything changes: use this INSTEAD of calling boss_status in a loop.",
      "The first call for a filter establishes a baseline and returns immediately; after that it returns the moment a state, question, report or card column changes, or after timeoutMs (default 60000, max 300000) with an explicit timedOut:true.",
      "Each wait iteration runs the same judgement pass the watchdog runs, so a worker whose turn ends without a report is noticed here within one iteration \u2014 you do not depend on the worker calling back.",
      "Changes are reported with kind: added | removed | state | question | report | card."
    ].join(" "),
    parameters: {
      taskKey: { type: "string", description: "Watch every subtask of this boss task." },
      subtaskId: { type: "string", description: "Watch exactly this subtask." },
      timeoutMs: { type: "integer", description: "How long to wait when nothing changes (default 60000, capped at 300000)." }
    },
    output: { schema: { type: "json" }, render: renderJson },
    async execute(args, exec) {
      const taskKey = typeof args.taskKey === "string" ? args.taskKey.trim() : "";
      const subtaskId = typeof args.subtaskId === "string" ? args.subtaskId.trim() : "";
      if (taskKey === "" && subtaskId === "") {
        return refused("invalid-argument", "boss_watch needs taskKey or subtaskId");
      }
      const raw = typeof args.timeoutMs === "number" ? args.timeoutMs : Number(args.timeoutMs);
      const timeoutMs = Number.isFinite(raw) ? Math.min(Math.max(raw, 1e3), 3e5) : 6e4;
      const result = await waitForChanges(
        deps,
        exec,
        { ...taskKey === "" ? {} : { taskKey }, ...subtaskId === "" ? {} : { subtaskId } },
        timeoutMs
      );
      return json({ ok: true, ...result });
    }
  });
}
function buildHealthTool(deps) {
  return defineTool({
    name: "boss_health",
    description: [
      "Read-only: is the boss watchdog actually running in THIS process, and if not, why not.",
      "Returns pollSeconds, watchdogStarted, cycles, lastPollAt/lastPollAgoMs, lastError (the last cycle failure verbatim),",
      "appliedAt, applyCount, stoppedReason, disposeCount, nonTerminalSubtasks, pid, plus restartSuspected with the",
      "restartReasons that fired (watchdog-not-started / poll-overdue / watchdog-stopped).",
      "It starts the timer if this process has none (pollSeconds > 0), so a hot reload that re-registered the tools",
      "without re-applying the plugin is healed by the first call instead of staying silently unwatched.",
      "Use it when the board and the ledger disagree, or after upgrading a build that carries a timer."
    ].join(" "),
    parameters: {},
    output: { schema: { type: "json" }, render: renderJson },
    async execute(_args, exec) {
      const startedBefore = ensureWatchdogFor(deps, exec) !== void 0;
      let ledger;
      let ledgerError;
      try {
        ledger = await readLedgerSerialized(deps.ledgerPath());
      } catch (error) {
        ledgerError = messageOf5(error);
      }
      const subtasks = Object.values(ledger?.subtasks ?? {}).filter((record) => record !== void 0);
      const nonTerminal = subtasks.filter((record) => !["done", "failed", "blocked", "yielded"].includes(record.state)).length;
      const health = await watchdogHealth(deps, nonTerminal);
      return json({
        ok: true,
        ...health,
        startedByThisCall: health.watchdogStarted && !startedBefore,
        subtasks: subtasks.length,
        ...ledgerError === void 0 ? {} : { ledgerError },
        ledgerPath: deps.ledgerPath(),
        auditDir: deps.auditDir(),
        note: health.restartSuspected ? "the watchdog does not look healthy: read restartReasons. A build that carries a timer only runs after a dsh web restart; touching a file re-registers the tools but not the timer." : "the watchdog is running (or deliberately disabled with pollSeconds: 0)"
      });
    }
  });
}

// src/presets.ts
var BOSS_PRESET_ID = "boss";
var WORKER_PRESET_ID = "boss-worker";
function shellRow() {
  return [
    { id: "tool-bash", name: "@deepseek-ai/dsh-tool-bash", disabled: process.platform === "win32" },
    { id: "tool-pwsh", name: "@deepseek-ai/dsh-tool-pwsh", disabled: process.platform !== "win32" }
  ];
}
function commonRows(persona, fsConfig) {
  return [
    { id: "persona", name: "@deepseek-ai/dsh-persona", config: { prefix: persona } },
    { id: "agent-instructions", name: "@deepseek-ai/dsh-agent-instructions", config: { maxBytes: 65536 } },
    { id: "time-context", name: "@deepseek-ai/dsh-time-context" },
    ...shellRow(),
    { id: "tool-fs", name: "@deepseek-ai/dsh-tool-fs", config: fsConfig },
    { id: "tool-fs-search", name: "@deepseek-ai/dsh-tool-fs-search", config: { sampleOverCapGlobResults: false } },
    { id: "tool-jobs", name: "@deepseek-ai/dsh-tool-jobs" },
    { id: "tool-schedule", name: "@deepseek-ai/dsh-tool-schedule" },
    { id: "skill-filesystem", name: "@deepseek-ai/dsh-skill-filesystem" },
    { id: "tool-skill", name: "@deepseek-ai/dsh-tool-skill" },
    { id: "command-goal", name: "@deepseek-ai/dsh-command-goal" },
    { id: "tool-goal", name: "@deepseek-ai/dsh-tool-goal" },
    // Plan mode is deliberately NOT mounted: its row requires the full
    // plan-policy section text, and neither role plans instead of acting — the
    // boss schedules and the worker executes a task book that is already decided.
    {
      id: "compaction",
      name: "cordis:group",
      group: true,
      isolate: { compaction: true, toolResultPruner: true },
      config: [
        { id: "compaction-basic", name: "@deepseek-ai/dsh-compaction-basic" },
        { id: "command-compact", name: "@deepseek-ai/dsh-command-compact" },
        { id: "tool-result-pruner", name: "@deepseek-ai/dsh-compaction-tool-result-pruner", config: { thresholdChars: 8192, headChars: 4096, tailChars: 1024 } }
      ]
    },
    { id: "tool-todo", name: "@deepseek-ai/dsh-tool-todo", config: { allowParallelInProgress: true } },
    { id: "tool-web", name: "@deepseek-ai/dsh-tool-web", config: { fetch: true, searchTimeoutMs: 6e4 } },
    { id: "present", name: "@deepseek-ai/dsh-tool-present" }
  ];
}
var BOSS_PERSONA = [
  "You are the boss agent of a DSH deployment: you plan, dispatch and review work that other sessions execute in OTHER workspaces.",
  "You do not edit code yourself \u2014 the file-editing tools are not mounted here on purpose.",
  "Every dispatched subtask must carry a self-contained task book, a declared boundary and an acceptance standard; read results back with boss_status and boss_collect, and never report a subtask as done without evidence.",
  "Every finding that changes what the user should do next reaches them through a message, not through silence."
].join(" ");
var WORKER_PERSONA = [
  "You are a boss worker: you execute one dispatched subtask inside ONE workspace and you stay inside it.",
  "You cannot see the dispatcher's conversation \u2014 the task book you were given is your whole brief.",
  "You never ask the user directly: any blocker goes into the open field of your structured report.",
  "You never run git reset, git clean, git stash or any other command that discards work in progress, and you never cross into another workspace."
].join(" ");
function bossComposition() {
  return commonRows(BOSS_PERSONA, { read: true, readImage: true, write: false, edit: false });
}
function workerComposition(workerMaskUrl, workerToolsUrl) {
  return [
    ...commonRows(WORKER_PERSONA, { read: true, readImage: true, write: true, edit: true }),
    { id: "boss-worker-mask", name: workerMaskUrl },
    { id: "boss-worker-tools", name: workerToolsUrl },
    // The direct ask tool stays unmounted for this role: a worker interrupts the
    // human only through boss_ask_parent, which the boss batches.
    { id: "tool-ask-user", name: "@deepseek-ai/dsh-tool-ask-user", disabled: true }
  ];
}
async function registerBossPresets(input) {
  const report = { at: Date.now(), registered: [] };
  const registry = input.registry;
  if (registry === void 0 || typeof registry.register !== "function") {
    report.registered.push({ id: BOSS_PRESET_ID, ok: false, reason: "no agentPresets service in this deployment" });
    report.registered.push({ id: WORKER_PRESET_ID, ok: false, reason: "no agentPresets service in this deployment" });
    return report;
  }
  const definitions = [
    {
      id: BOSS_PRESET_ID,
      name: "\u8001\u677F\u6A21\u5F0F",
      description: "\u53EA\u8C03\u5EA6\u4E0D\u4E0B\u573A\uFF1Aboss_* \u6D3E\u53D1/\u56DE\u8BFB/\u6536\u5C3E\u5DE5\u5177\uFF0C\u6587\u4EF6\u5199\u5165\u5DE5\u5177\u4E0D\u6302\u8F7D\u3002",
      order: 5,
      plugins: bossComposition()
    },
    {
      id: WORKER_PRESET_ID,
      name: "\u8001\u677F-worker",
      description: "\u88AB\u6D3E\u53D1\u7684\u6267\u884C\u8005\uFF1A\u5E38\u89C4\u8BFB\u5199\u4E0E\u547D\u4EE4\u5DE5\u5177\uFF0C\u770B\u4E0D\u5230 boss_* \u6D3E\u53D1\u5DE5\u5177\u3002",
      order: 6,
      plugins: workerComposition(input.workerMaskUrl, input.workerToolsUrl)
    }
  ];
  for (const definition of definitions) {
    try {
      const dispose = await registry.register(definition);
      input.onDispose(dispose);
      report.registered.push({ id: definition.id, ok: true });
    } catch (error) {
      report.registered.push({ id: definition.id, ok: false, reason: messageOf6(error) });
    }
  }
  if (typeof registry.list === "function") {
    try {
      const rows = await registry.list();
      report.roster = rows.filter((row) => row.id === BOSS_PRESET_ID || row.id === WORKER_PRESET_ID).map((row) => ({ id: row.id, broken: row.broken ?? null }));
    } catch (error) {
      report.roster = { readFailed: messageOf6(error) };
    }
  }
  return report;
}
function messageOf6(error) {
  return error instanceof Error ? error.message : String(error);
}

// src/worker-tools.ts
import { defineTool as defineTool2 } from "@deepseek-ai/dsh-tools";
var WORKER_TOOL_NAMES = ["boss_report", "boss_ask_parent"];
function boardOf(host) {
  return typeof host.board === "function" ? host.board() : host.board;
}
function renderJson2(_args, value) {
  return [{ type: "text", text: JSON.stringify(value, null, 2) }];
}
function json2(value) {
  return value;
}
function refused2(code, message, extra) {
  return json2({ ok: false, code, message, ...extra });
}
function messageOf7(error) {
  return error instanceof Error ? error.message : String(error);
}
function callingSessionId(exec) {
  const agent = exec?.agent;
  const id = agent?.session?.id ?? agent?.session?.header?.id ?? agent?.id;
  return typeof id === "string" ? id : "";
}
function stringList(value) {
  return Array.isArray(value) ? value.filter((item) => typeof item === "string" && item.trim() !== "").map((item) => item.trim()) : [];
}
function buildWorkerTools(deps) {
  return [buildReportTool(deps), buildAskTool(deps)];
}
async function resolveCall(deps, exec) {
  const sessionId = callingSessionId(exec);
  if (sessionId === "") {
    return { ok: false, sessionId, value: refused2("session-not-identified", "this tool must run inside a worker session; no session id was available") };
  }
  const host = deps.host();
  if (host === void 0 || typeof host.gateway !== "function" || typeof host.ledgerPath !== "string") {
    return { ok: false, sessionId, value: refused2("host-unavailable", "the dsh-boss-agent host row is not mounted in this deployment, so the subtask cannot be reached") };
  }
  const ledger = await readLedgerSerialized(host.ledgerPath);
  const found = subtaskBySession(ledger, sessionId);
  if (found === void 0) {
    return {
      ok: false,
      sessionId,
      value: refused2("subtask-not-found", "session " + sessionId + " is not a boss subtask in " + host.ledgerPath + "; this tool only serves sessions the boss dispatched")
    };
  }
  if (found.record.yielded !== void 0) {
    return {
      ok: false,
      sessionId,
      value: refused2("yielded", "subtask " + found.subtaskId + " was taken over by " + found.record.yielded.by + " at " + new Date(found.record.yielded.at).toISOString() + ", so the boss agent no longer accepts reports for it", { subtaskId: found.subtaskId })
    };
  }
  return { ok: true, host, sessionId, subtaskId: found.subtaskId };
}
function buildReportTool(deps) {
  return defineTool2({
    name: "boss_report",
    description: [
      "Hand the structured result of this subtask back to the boss agent and finish.",
      'Call it once, as the last thing you do. It writes the report into the boss ledger and marks the subtask done \u2014 there is no separate "submit" step and no need to paste the JSON into your reply (a fenced JSON block in the last reply is still accepted as a fallback).',
      "Fields: summary (required), changedFiles[], commands[{cmd,exit,tail}], evidence[], artifacts[], branch, open[]. Missing fields are stored as empty lists.",
      "A refusal (ok:false) means your subtask is unknown or was taken over; the reason names which."
    ].join(" "),
    parameters: {
      summary: { type: "string", required: true, description: "One sentence: what was done, and how it turned out." },
      changedFiles: { type: "array", items: { type: "string" }, description: "Workspace-relative paths you changed." },
      commands: {
        type: "array",
        description: "Commands you actually ran, with exit code and the output tail.",
        items: {
          type: "object",
          additionalProperties: false,
          properties: {
            cmd: { type: "string", required: true, description: "The command." },
            exit: { type: "integer", description: "Exit code." },
            tail: { type: "string", description: "Last lines of output." }
          }
        }
      },
      evidence: { type: "array", items: { type: "string" }, description: "Checkable evidence: test names, log lines, artifact paths." },
      artifacts: { type: "array", items: { type: "string" }, description: "Absolute paths of products or reports." },
      branch: { type: "string", description: "The branch you are on." },
      open: { type: "array", items: { type: "string" }, description: "Unfinished items, risks, or decisions the boss must make." }
    },
    output: { schema: { type: "json" }, render: renderJson2 },
    async execute(args, exec) {
      const summary = String(args.summary ?? "").trim();
      if (summary === "") return refused2("invalid-argument", "summary must not be empty");
      const resolved = await resolveCall(deps, exec);
      if (!resolved.ok) return resolved.value;
      const report = {
        summary,
        changedFiles: stringList(args.changedFiles),
        commands: Array.isArray(args.commands) ? args.commands.map((item) => {
          const entry = item ?? {};
          return {
            cmd: String(entry.cmd ?? ""),
            ...typeof entry.exit === "number" ? { exit: entry.exit } : {},
            ...typeof entry.tail === "string" ? { tail: entry.tail } : {}
          };
        }) : [],
        evidence: stringList(args.evidence),
        artifacts: stringList(args.artifacts),
        branch: typeof args.branch === "string" ? args.branch.trim() : "",
        open: stringList(args.open)
      };
      const now = Date.now();
      let cardId;
      await updateLedger(resolved.host.ledgerPath, (ledger) => {
        const target = ledger.subtasks[resolved.subtaskId];
        if (target === void 0) return;
        target.result = report;
        target.reportChannel = "boss_report";
        target.state = "done";
        target.lastActivityAt = now;
        cardId = target.cardId;
      });
      let cardSettled = false;
      let boardWarning;
      if (cardId !== void 0 && cardId !== "") {
        try {
          const write = await boardOf(resolved.host).recordOutcome(exec, cardId, "succeeded", summary.slice(0, 400));
          cardSettled = write.ok;
          if (!write.ok) boardWarning = write.warning;
          if (write.ok) {
            await updateLedger(resolved.host.ledgerPath, (ledger) => {
              const target = ledger.subtasks[resolved.subtaskId];
              if (target === void 0) return;
              target.settled = { at: Date.now(), outcome: "succeeded", cardId };
            });
          }
        } catch (error) {
          boardWarning = "board-settle-failed: " + messageOf7(error) + " (the report itself is stored)";
        }
      }
      if (resolved.host.auditDir !== void 0) {
        void appendAudit(resolved.host.auditDir, "report", {
          subtaskId: resolved.subtaskId,
          ...cardId === void 0 ? {} : { cardId },
          sessionId: resolved.sessionId,
          actor: "boss-worker",
          detail: { summary, cardSettled, reportChannel: "boss_report" }
        });
      }
      return json2({
        ok: true,
        subtaskId: resolved.subtaskId,
        state: "done",
        cardSettled,
        ...boardWarning === void 0 ? {} : { boardWarning },
        note: "The boss agent reads this report with boss_collect or boss_summary."
      });
    }
  });
}
function buildAskTool(deps) {
  return defineTool2({
    name: "boss_ask_parent",
    description: [
      "Ask the boss agent a question when the task book does not settle a decision you cannot make yourself.",
      "DO NOT ask the user directly \u2014 you have no channel to them. This tool parks your subtask in waiting_answer, records the question, and returns immediately: your turn is NOT blocked, so finish what you can and report when done.",
      "The boss answers with boss_answer and the answer arrives in this session as a normal message; continue from there.",
      "Give one focused question, and options[] when the choice is enumerable \u2014 the boss batches every open question and asks the human once."
    ].join(" "),
    parameters: {
      question: { type: "string", required: true, description: "The single decision you need answered." },
      options: { type: "array", items: { type: "string" }, description: "Enumerated choices, when the answer is one of them." },
      context: { type: "string", description: "What you already know and what you tried, so the boss can answer without re-reading your work." }
    },
    output: { schema: { type: "json" }, render: renderJson2 },
    async execute(args, exec) {
      const text = String(args.question ?? "").trim();
      if (text === "") return refused2("invalid-argument", "question must not be empty");
      const resolved = await resolveCall(deps, exec);
      if (!resolved.ok) return resolved.value;
      const now = Date.now();
      const question = newQuestion({
        text,
        ...stringList(args.options).length === 0 ? {} : { options: stringList(args.options) },
        ...typeof args.context === "string" ? { context: args.context } : {},
        now
      });
      try {
        await updateLedger(resolved.host.ledgerPath, (ledger) => {
          const target = ledger.subtasks[resolved.subtaskId];
          if (target === void 0) return;
          target.questions = [...target.questions ?? [], question];
          target.state = "waiting_answer";
          target.lastActivityAt = now;
        });
      } catch (error) {
        const reason = messageOf7(error);
        await resolved.host.gateway().prompt(
          resolved.sessionId,
          "\u3010dsh-boss-agent\u3011\u95EE\u9898\u767B\u8BB0\u5931\u8D25\uFF08" + reason + "\uFF09\uFF0C\u6240\u4EE5\u5B83\u4E0D\u4F1A\u51FA\u73B0\u5728 boss \u7684 inbox \u91CC\u3002\u8BF7\u628A\u5B83\u5199\u8FDB\u56DE\u62A5\u7684 open \u5B57\u6BB5\uFF0C\u6216\u91CD\u65B0\u8C03\u7528 boss_ask_parent\u3002\u95EE\u9898\u539F\u6587\uFF1A\n" + text
        ).catch(() => void 0);
        return refused2("ledger-write-failed", reason, { question: text, deliveredAsMessage: true });
      }
      if (resolved.host.auditDir !== void 0) {
        void appendAudit(resolved.host.auditDir, "ask", {
          subtaskId: resolved.subtaskId,
          sessionId: resolved.sessionId,
          actor: "boss-worker",
          detail: { questionId: question.id, question: text, options: question.options, context: question.context }
        });
      }
      return json2({
        ok: true,
        subtaskId: resolved.subtaskId,
        questionId: question.id,
        state: "waiting_answer",
        note: "Recorded. The boss sees it in boss_inbox; keep working or report \u2014 this turn is not blocked."
      });
    }
  });
}

// src/index.ts
var name = "@linxin666/dsh-boss-agent";
var inject = ["tools"];
function service(ctx, serviceName) {
  try {
    const value = ctx.get(serviceName);
    return value === void 0 ? void 0 : value;
  } catch {
    return void 0;
  }
}
function apply(ctx, config) {
  let peer;
  let peerAttempted = false;
  const currentPeer = () => {
    if (peerAttempted) return peer;
    peerAttempted = true;
    const connection = service(ctx, "connection");
    if (connection !== void 0 && typeof connection.createPeer === "function") {
      peer = connection.createPeer({ principal: { kind: "owner" } });
    }
    return peer;
  };
  const gateway = () => {
    const face2 = service(ctx, "typertGateway");
    if (face2 === void 0 || typeof face2.invoke !== "function") {
      throw new Error("the typertGateway service is not available in this deployment; boss tools need it to drive another workspace");
    }
    return new BossGateway(face2, currentPeer());
  };
  const registry = service(ctx, "tools");
  if (registry === void 0 || typeof registry.register !== "function") {
    throw new Error("the tools registry is not available; boss tools cannot be registered");
  }
  const board = new BoardBridge(() => service(ctx, "tools"));
  const auditDir = defaultAuditDir();
  const presetState = {};
  const deps = {
    config: () => config,
    gateway,
    ledgerPath: () => defaultLedgerPath(),
    auditDir: () => auditDir,
    board: () => board,
    tools: () => service(ctx, "tools"),
    presetIds: () => presetState.ids
  };
  for (const definition of buildBossTools(deps)) registry.register(definition);
  const watchdog = startWatchdog(deps, {}, (error) => {
    console.warn("[dsh-boss-agent] watchdog cycle failed: " + (error instanceof Error ? error.message : String(error)));
  });
  if (watchdog !== void 0) {
    try {
      const disposable = ctx;
      if (typeof disposable.effect === "function") disposable.effect(() => () => watchdog.stop("disposed"));
    } catch {
    }
  }
  const face = {
    config: () => config,
    gateway,
    ledgerPath: defaultLedgerPath(),
    auditDir,
    board,
    tools: () => service(ctx, "tools"),
    presetIds: () => presetState.ids,
    presetsReport: () => presetState.report
  };
  const publish = (target) => {
    try {
      const provider = target;
      if (typeof provider.provide === "function") provider.provide("bossAgent", face);
    } catch {
    }
  };
  publish(ctx);
  publish(ctx.root);
  const workerMaskUrl = new URL("./preset-worker.js", import.meta.url).href;
  const workerToolsUrl = new URL("./worker-tools.js", import.meta.url).href;
  const finish = (report) => {
    presetState.report = report;
    if (report.registered.some((entry) => entry.id === WORKER_PRESET_ID && entry.ok)) {
      presetState.ids = { worker: WORKER_PRESET_ID };
    }
    void writeAuditFile(join5(auditDir, "presets.json"), report).catch(() => void 0);
    const failed = report.registered.filter((entry) => !entry.ok);
    for (const entry of failed) console.warn("[dsh-boss-agent] preset " + entry.id + " was NOT registered: " + (entry.reason ?? "unknown reason"));
    return report;
  };
  if (!readSwitch(config, "presets")) {
    finish({ at: Date.now(), registered: [] });
  } else {
    const start = (hostCtx) => {
      const presets = service(hostCtx, "agentPresets");
      const onDispose = (dispose) => {
        if (typeof hostCtx.effect === "function") hostCtx.effect(() => () => {
          void dispose();
        });
      };
      const timer = setTimeout(() => {
        void registerBossPresets({ registry: presets, workerMaskUrl, workerToolsUrl, onDispose }).then(finish).catch((error) => {
          finish({ at: Date.now(), registered: [{ id: "boss", ok: false, reason: String(error) }] });
        });
      }, 0);
      void timer;
    };
    if (typeof ctx.inject === "function") {
      try {
        ctx.inject(["agentPresets"], (scoped) => {
          start(scoped ?? ctx);
          return () => void 0;
        });
      } catch {
        start(ctx);
      }
    } else {
      start(ctx);
    }
  }
}
export {
  BOSS_AGENT_INITIATOR,
  BOSS_PRESET_ID,
  BOSS_TAG,
  BOSS_TOOL_NAMES,
  BoardBridge,
  BossGateway,
  TERMINAL_STATES,
  WORKER_PRESET_ID,
  WORKER_TOOL_NAMES,
  apply,
  bossComposition,
  buildBossTools,
  buildTaskBook,
  buildTaskCore,
  buildWorkerTools,
  callingSessionId,
  cardFacts,
  defaultAuditDir,
  defaultLedgerPath,
  detectTakeover,
  diffAgainstBaseline,
  ensureWatchdog,
  expireWaiting,
  inject,
  insideBoundary,
  isSettled,
  judgeLiveness,
  judgeWorkspace,
  name,
  openQuestions,
  parentTag,
  probeSession,
  projectParent,
  projectSubtask,
  readGitState,
  readLedger,
  registerBossPresets,
  replyHasReport,
  runPoll,
  selectWorkspace,
  sessionTitle,
  setWatchdogFault,
  startWatchdog,
  stateTag,
  subtaskBySession,
  updateLedger,
  waitForChanges,
  watchdogFaultArmed,
  watchdogHealth,
  watchdogStatePath,
  workerComposition,
  writeLedger
};
