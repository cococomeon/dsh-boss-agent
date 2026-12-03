// src/index.ts
import { join as join3 } from "node:path";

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
  return join(home, ".dsh", "boss-agent", "ledger.json");
}
function defaultAuditDir(home = homedir()) {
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
import { join as join2 } from "node:path";
import { defineTool } from "@deepseek-ai/dsh-tools";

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
    "\u6700\u540E\u4E00\u6761\u56DE\u590D\u5FC5\u987B\u5305\u542B\u4E00\u4E2A ```json \u4EE3\u7801\u5757\uFF0C\u5B57\u6BB5\u56FA\u5B9A\u5982\u4E0B\uFF08\u6CA1\u6709\u5185\u5BB9\u5C31\u7ED9\u7A7A\u6570\u7EC4/\u7A7A\u5B57\u7B26\u4E32\uFF0C\u4E0D\u8981\u7701\u7565\u5B57\u6BB5\uFF09\uFF1A",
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
    "\u4EE3\u7801\u5757\u4E4B\u5916\u53EF\u4EE5\u5199\u8BF4\u660E\uFF0C\u4F46\u4E0D\u8981\u518D\u7528\u522B\u7684\u7ED3\u6784\u66FF\u4EE3\u5B83\u3002",
    "",
    "# 7. \u7EA2\u7EBF",
    "- \u4E0D\u76F4\u63A5\u95EE\u7528\u6237\u3002\u4EFB\u4F55\u963B\u585E\u90FD\u5199\u8FDB open\uFF0C\u5E76\u628A\u5DF2\u5C1D\u8BD5\u7684\u52A8\u4F5C\u5199\u8FDB commands\u3002",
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
    return { branch: "", files: [], digest: digestOf([]), reason: "git status failed: " + messageOf2(error) };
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
    reason = "git branch failed: " + messageOf2(error);
  }
  return { branch, files, digest: digestOf(files), ...reason === void 0 ? {} : { reason } };
}
function messageOf2(error) {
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
      reason: "guard-failed: workspace_guard_check threw (" + messageOf3(error) + "), so occupancy was NOT checked for " + path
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
function messageOf3(error) {
  return error instanceof Error ? error.message : String(error);
}

// src/tools.ts
var BOSS_TOOL_NAMES = ["boss_dispatch", "boss_status", "boss_collect", "boss_close"];
function renderJson(_args, value) {
  return [{ type: "text", text: JSON.stringify(value, null, 2) }];
}
function json(value) {
  return value;
}
function refused(code, message, extra) {
  return json({ ok: false, code, message, ...extra });
}
function messageOf4(error) {
  return error instanceof Error ? error.message : String(error);
}
var OUTPUT_TAIL_CHARS = 2e3;
function baselinePath(deps, subtaskId) {
  return join2(deps.auditDir(), "baseline", subtaskId + ".json");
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
    ...record.closed === void 0 ? {} : { closed: record.closed }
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
      warning: "workspace-lookup-failed: could not read the workspace registry (" + messageOf4(error) + "), so the child session is created with cwd and is NOT listed under any workspace in the GUI."
    };
  }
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
  return [buildDispatchTool(deps), buildStatusTool(deps), buildCollectTool(deps), buildCloseTool(deps)];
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
      const gateway = deps.gateway();
      const registration = await resolveRegistration(gateway, workspacePath);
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
      const replay = readSwitch(config, "boardMirror") ? await readLedgerSerialized(deps.ledgerPath()) : void 0;
      const knownTask = replay?.tasks?.[taskKey];
      if (readSwitch(config, "boardMirror")) {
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
        if (child.ok) cardId = child.cardId;
        else if (child.warning !== void 0) warnings.push(child.warning);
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
          warnings.push('agent-preset-unavailable: session/create refused preset "' + presetId + '" (' + messageOf4(error) + "); the child runs on the deployment default, so it MAY see boss_* tools.");
        } catch (caught) {
          retryError = caught;
        }
        if (!retried) {
          if (effectiveWorkspaceId === void 0) {
            const reason = messageOf4(presetId === void 0 ? error : retryError);
            if (cardId !== void 0) {
              await deps.board().recordOutcome(exec, cardId, "failed", "dispatch failed before a session existed: " + reason);
            }
            return refused("session-create-failed", reason, { workspacePath, ...cardId === void 0 ? {} : { cardId } });
          }
          warnings.push("workspace-attach-failed: session/create with workspaceId " + effectiveWorkspaceId + " failed (" + messageOf4(retryError) + "); created with cwd instead, so the session is NOT listed under a workspace.");
          const lost = effectiveWorkspaceId;
          effectiveWorkspaceId = void 0;
          try {
            sessionId = await gateway.createSession({ cwd: workspacePath });
          } catch (lastError) {
            return refused("session-create-failed", messageOf4(lastError), { workspacePath, workspaceId: lost, ...cardId === void 0 ? {} : { cardId } });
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
        const reason = messageOf4(error);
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
      return json({
        ok: true,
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
    async execute(args) {
      const wanted = typeof args.subtaskId === "string" ? args.subtaskId.trim() : "";
      const ledger = await readLedgerSerialized(deps.ledgerPath());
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
        try {
          events = await gateway.recentEvents(record.sessionId);
          const text = await gateway.lastAssistantText(record.sessionId).catch(() => "");
          lastOutput = text.length <= OUTPUT_TAIL_CHARS ? text : text.slice(-OUTPUT_TAIL_CHARS);
        } catch (error) {
          note = "session read failed: " + messageOf4(error);
        }
        const derived = deriveState(record, events, stallMinutes, Date.now());
        if (derived.state !== record.state || derived.lastActivityAt !== record.lastActivityAt) {
          refreshed.push({ id, state: derived.state, lastActivityAt: derived.lastActivityAt });
        }
        const verification = await verifySubtask(deps, id, record).catch((error) => ({
          warnings: ["verification-failed: " + messageOf4(error)]
        }));
        rows.push({
          ...subtaskView(id, record),
          state: derived.state,
          lastActivityAt: derived.lastActivityAt,
          lastOutput,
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
            if (target === void 0) continue;
            target.state = entry.state;
            target.lastActivityAt = entry.lastActivityAt;
          }
        });
      }
      return json({ ok: true, count: rows.length, subtasks: rows });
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
      const ledger = await readLedgerSerialized(deps.ledgerPath());
      const record = ledger.subtasks[subtaskId];
      if (record === void 0) return refused("subtask-not-found", "no subtask with id " + subtaskId);
      let text = "";
      try {
        text = await deps.gateway().lastAssistantText(record.sessionId);
      } catch (error) {
        return refused("session-read-failed", messageOf4(error), { subtaskId, sessionId: record.sessionId });
      }
      const verification = await verifySubtask(deps, subtaskId, record);
      const report = parseReport(text);
      if (report === void 0) {
        const settled2 = await settleCard(deps, exec, subtaskId, record, "failed", "collected without a structured report");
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
      const gateway = deps.gateway();
      let cancelled = false;
      try {
        cancelled = await gateway.cancelTurn(record.sessionId);
        if (!cancelled) warnings.push("cancel-refused: the session controller did not accept the cancellation of " + record.sessionId);
      } catch (error) {
        warnings.push("cancel-failed: session/cancel threw for " + record.sessionId + ": " + messageOf4(error));
      }
      let archived = false;
      if (archiveWanted) {
        try {
          const archivedIds = await gateway.archiveSession(record.sessionId, true);
          archived = archivedIds.includes(record.sessionId);
          if (!archived) warnings.push("archive-not-confirmed: workspace/archiveSession returned " + JSON.stringify(archivedIds) + ", which does not list " + record.sessionId);
        } catch (error) {
          warnings.push("archive-failed: workspace/archiveSession threw for " + record.sessionId + ": " + messageOf4(error) + " (the turn cancellation above still stands)");
        }
      }
      const hasReport = record.result !== void 0 && Object.keys(record.result).length > 0;
      const outcome = hasReport ? "succeeded" : "failed";
      const settled = await settleCard(deps, exec, subtaskId, record, outcome, hasReport ? "closed by boss-agent after a structured report" : "closed by boss-agent without a structured report");
      if (settled.warning !== void 0) warnings.push(settled.warning);
      const closed = {
        at: Date.now(),
        cancelled,
        archived,
        ...warnings.length === 0 ? {} : { reason: warnings.join(" | ") }
      };
      await updateLedger(deps.ledgerPath(), (current) => {
        const target = current.subtasks[subtaskId];
        if (target === void 0) return;
        target.closed = closed;
        target.state = hasReport ? "done" : "failed";
        target.lastActivityAt = closed.at;
        if (settled.settled) target.settled = { at: closed.at, outcome, ...record.cardId === void 0 ? {} : { cardId: record.cardId } };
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
function workerComposition(workerPluginUrl) {
  return [
    ...commonRows(WORKER_PERSONA, { read: true, readImage: true, write: true, edit: true }),
    // The mask row: it removes this package's boss_* tools from every worker
    // session's surface, which the global registration cannot do by itself.
    { id: "boss-worker-tools", name: workerPluginUrl },
    // M2 reserves boss_report / boss_ask_parent here. They are NOT listed yet:
    // a row naming an unbuilt entry fails the whole preset mount.
    // The direct ask tool stays unmounted for this role so a worker cannot
    // interrupt the user mid-dispatch; its questions go into the report.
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
      plugins: workerComposition(input.workerPluginUrl)
    }
  ];
  for (const definition of definitions) {
    try {
      const dispose = await registry.register(definition);
      input.onDispose(dispose);
      report.registered.push({ id: definition.id, ok: true });
    } catch (error) {
      report.registered.push({ id: definition.id, ok: false, reason: messageOf5(error) });
    }
  }
  if (typeof registry.list === "function") {
    try {
      const rows = await registry.list();
      report.roster = rows.filter((row) => row.id === BOSS_PRESET_ID || row.id === WORKER_PRESET_ID).map((row) => ({ id: row.id, broken: row.broken ?? null }));
    } catch (error) {
      report.roster = { readFailed: messageOf5(error) };
    }
  }
  return report;
}
function messageOf5(error) {
  return error instanceof Error ? error.message : String(error);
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
  const workerPluginUrl = new URL("./preset-worker.js", import.meta.url).href;
  const finish = (report) => {
    presetState.report = report;
    if (report.registered.some((entry) => entry.id === WORKER_PRESET_ID && entry.ok)) {
      presetState.ids = { worker: WORKER_PRESET_ID };
    }
    void writeAuditFile(join3(auditDir, "presets.json"), report).catch(() => void 0);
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
        void registerBossPresets({ registry: presets, workerPluginUrl, onDispose }).then(finish).catch((error) => {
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
  BOSS_PRESET_ID,
  BOSS_TAG,
  BOSS_TOOL_NAMES,
  BoardBridge,
  BossGateway,
  WORKER_PRESET_ID,
  apply,
  bossComposition,
  buildBossTools,
  buildTaskBook,
  buildTaskCore,
  defaultAuditDir,
  defaultLedgerPath,
  diffAgainstBaseline,
  inject,
  insideBoundary,
  judgeWorkspace,
  name,
  parentTag,
  readGitState,
  readLedger,
  registerBossPresets,
  selectWorkspace,
  sessionTitle,
  updateLedger,
  workerComposition,
  writeLedger
};
