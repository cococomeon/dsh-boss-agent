// src/ledger.ts
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
function defaultLedgerPath(home = homedir()) {
  return join(home, ".dsh", "boss-agent", "ledger.json");
}
function emptyLedger() {
  return { version: 1, tasks: {}, subtasks: {} };
}
var queue = Promise.resolve();
function serialized(operation) {
  const run = queue.then(operation, operation);
  queue = run.catch(() => void 0);
  return run;
}
async function readLedger(path = defaultLedgerPath()) {
  try {
    const text = await readFile(path, "utf8");
    const parsed = JSON.parse(text);
    if (parsed === null || typeof parsed !== "object") return emptyLedger();
    return {
      version: 1,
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
      ...input.cwd === void 0 ? {} : { cwd: input.cwd }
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

// src/tools.ts
import { stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { defineTool } from "@deepseek-ai/dsh-tools";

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
function sessionTitle(product, goal) {
  const head = goal.replace(/\s+/g, " ").trim().slice(0, 40);
  return "[boss] " + product + ":" + head;
}

// src/tools.ts
var BOSS_TOOL_NAMES = ["boss_dispatch", "boss_status", "boss_collect"];
function renderJson(_args, value) {
  return [{ type: "text", text: JSON.stringify(value, null, 2) }];
}
function json(value) {
  return value;
}
function refused(code, message, extra) {
  return json({ ok: false, code, message, ...extra });
}
function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}
var OUTPUT_TAIL_CHARS = 2e3;
async function resolveWorkspace(deps, product, explicit) {
  const fromConfig = readProduct(deps.config(), product)?.workspaces?.[0];
  const candidate = (explicit ?? "").trim() !== "" ? explicit.trim() : fromConfig;
  if (candidate === void 0 || candidate.trim() === "") {
    return { error: refused("workspace-unresolved", "no workspace: pass workspacePath, or configure products." + product + ".workspaces") };
  }
  if (!isAbsolute(candidate)) {
    return { error: refused("workspace-not-absolute", "workspacePath must be absolute: " + candidate) };
  }
  try {
    const info = await stat(candidate);
    if (!info.isDirectory()) return { error: refused("workspace-not-directory", candidate + " is not a directory") };
  } catch {
    return { error: refused("workspace-missing", candidate + " does not exist") };
  }
  return { path: candidate };
}
function resolveRoute(deps, product, pinned) {
  if (pinned !== void 0) return pinned;
  const configured = readProduct(deps.config(), product)?.model;
  return configured ?? readBossModel(deps.config());
}
function newSubtask(input) {
  return {
    product: input.product,
    goal: input.goal,
    workspacePath: input.workspacePath,
    workspaceId: input.workspaceId,
    branch: input.branch,
    sessionId: input.sessionId,
    state: "running",
    createdAt: input.now,
    lastActivityAt: input.now,
    baseline: { branch: input.branch, dirtyFiles: 0 },
    result: {},
    prompt: input.prompt
  };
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
    lastActivityAt: record.lastActivityAt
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
  const blocks = [...text.matchAll(/```(?:json)?\s*\n([\s\S]*?)```/gu)];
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
      warning: "workspace-lookup-failed: could not read the workspace registry (" + messageOf(error) + "), so the child session is created with cwd and is NOT listed under any workspace in the GUI."
    };
  }
}
function buildBossTools(deps) {
  return [buildDispatchTool(deps), buildStatusTool(deps), buildCollectTool(deps)];
}
function buildDispatchTool(deps) {
  return defineTool({
    name: "boss_dispatch",
    description: [
      "Dispatch a subtask into ANOTHER workspace by creating a real DSH session in it (M0: a new session per dispatch).",
      "Resolves the workspace from an explicit workspacePath, else from the plugin config products.<product>.workspaces[0]; reverse-resolves that directory to a REGISTERED DSH Workspace and creates the session inside it, so the session appears in the GUI workspace list.",
      'Creates the session, renames it to "[boss] <product>:<goal>", and queues a self-contained 7-section task book.',
      "A directory that is not a registered Workspace still dispatches (with cwd) but comes back with a warning and an empty workspaceId \u2014 it is NOT silently treated as registered.",
      "Returns { subtaskId, sessionId, workspaceId, workspacePath, branch, warning? }. Read progress with boss_status and the structured report with boss_collect.",
      "The child session sees only the task book \u2014 never this conversation \u2014 so the goal must be self-contained."
    ].join(" "),
    parameters: {
      product: { type: "string", required: true, description: "Product (or topic) key, used for config lookup and the session title." },
      goal: { type: "string", required: true, description: "The task, written as a self-contained instruction for the child session." },
      boundary: {
        type: "array",
        items: { type: "string" },
        description: "Files or areas the child must stay inside. Omitted: only what the task needs."
      },
      acceptance: {
        type: "array",
        items: { type: "string" },
        description: "How the child proves the work is done. Omitted: build/tests pass with evidence."
      },
      workspacePath: { type: "string", description: "Absolute workspace path. Omitted: the first workspace configured for the product." },
      branch: { type: "string", description: "Branch already decided for this task. Omitted: the branch the workspace is already on." },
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
    async execute(args) {
      const product = String(args.product ?? "").trim();
      const goal = String(args.goal ?? "").trim();
      if (product === "") return refused("invalid-argument", "product must not be empty");
      if (goal === "") return refused("invalid-argument", "goal must not be empty");
      const resolved = await resolveWorkspace(deps, product, typeof args.workspacePath === "string" ? args.workspacePath : void 0);
      if ("error" in resolved) return resolved.error;
      const workspacePath = resolved.path;
      const branch = typeof args.branch === "string" ? args.branch.trim() : "";
      const pinned = args.model === void 0 ? void 0 : { provider: String(args.model.provider), model: String(args.model.model) };
      const route = resolveRoute(deps, product, pinned);
      const gateway = deps.gateway();
      const prompt = buildTaskBook({
        product,
        goal,
        workspacePath,
        ...branch === "" ? {} : { branch },
        ...args.boundary === void 0 ? {} : { boundary: args.boundary },
        ...args.acceptance === void 0 ? {} : { acceptance: args.acceptance }
      });
      const subtaskId = "sub-" + crypto.randomUUID();
      const now = Date.now();
      const registration = await resolveRegistration(gateway, workspacePath);
      const warnings = registration.warning === void 0 ? [] : [registration.warning];
      let sessionId;
      let workspaceId = registration.workspaceId;
      try {
        sessionId = workspaceId === void 0 ? await gateway.createSession({ cwd: workspacePath }) : await gateway.createSession({ workspaceId });
      } catch (error) {
        if (workspaceId === void 0) {
          return refused("session-create-failed", messageOf(error), { workspacePath });
        }
        warnings.push("workspace-attach-failed: session/create with workspaceId " + workspaceId + " failed (" + messageOf(error) + "); created with cwd instead, so the session is NOT listed under a workspace.");
        const lost = workspaceId;
        workspaceId = void 0;
        try {
          sessionId = await gateway.createSession({ cwd: workspacePath });
        } catch (retryError) {
          return refused("session-create-failed", messageOf(retryError), { workspacePath, workspaceId: lost });
        }
      }
      await gateway.renameSession(sessionId, sessionTitle(product, goal)).catch(() => void 0);
      const record = newSubtask({
        product,
        goal,
        workspacePath,
        workspaceId: workspaceId ?? "",
        branch,
        sessionId,
        prompt,
        now
      });
      await updateLedger(deps.ledgerPath(), (ledger) => {
        ledger.subtasks[subtaskId] = record;
      });
      try {
        if (route !== void 0) {
          await gateway.selectModel(sessionId, route).catch((error) => {
            console.warn("[dsh-boss-agent] session/selectModel failed for " + sessionId + "; the session keeps its default route:", error);
          });
        }
        await gateway.prompt(sessionId, prompt);
      } catch (error) {
        const reason = messageOf(error);
        await updateLedger(deps.ledgerPath(), (ledger) => {
          const existing = ledger.subtasks[subtaskId];
          if (existing !== void 0) {
            existing.state = "failed";
            existing.result = { reason };
          }
        });
        return refused("prompt-failed", reason, { subtaskId, sessionId, workspacePath, workspaceId: workspaceId ?? "" });
      }
      return json({
        ok: true,
        subtaskId,
        sessionId,
        workspaceId: workspaceId ?? "",
        workspacePath,
        branch,
        ...route === void 0 ? {} : { model: route },
        ...warnings.length === 0 ? {} : { warning: warnings.join(" | ") },
        note: "The child session runs asynchronously. Read it with boss_status, and its structured report with boss_collect."
      });
    }
  });
}
function buildStatusTool(deps) {
  return defineTool({
    name: "boss_status",
    description: [
      "Report every dispatched subtask, or one of them, with its state and the tail of its LATEST output (about 2000 characters) read from the child session history.",
      "The state is refreshed from the child session on every call: a closed turn moves a running subtask to done, and a running subtask whose newest event is older than stallMinutes moves to stalled.",
      "Read-only apart from that state refresh. Use boss_collect for the structured report."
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
          note = "session read failed: " + messageOf(error);
        }
        const derived = deriveState(record, events, stallMinutes, Date.now());
        if (derived.state !== record.state || derived.lastActivityAt !== record.lastActivityAt) {
          refreshed.push({ id, state: derived.state, lastActivityAt: derived.lastActivityAt });
        }
        rows.push({
          ...subtaskView(id, record),
          state: derived.state,
          lastActivityAt: derived.lastActivityAt,
          lastOutput,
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
      "The block must carry summary, changedFiles[], commands[{cmd,exit,tail}], evidence[], artifacts[], branch and open[].",
      'Returns { state:"failed", reason:"no structured report" } when that last reply carries no parseable JSON block \u2014 read its raw words with boss_status instead.'
    ].join(" "),
    parameters: {
      subtaskId: { type: "string", required: true, description: "The subtask to collect, as returned by boss_dispatch." }
    },
    output: {
      schema: { type: "json" },
      render: renderJson
    },
    async execute(args) {
      const subtaskId = String(args.subtaskId ?? "").trim();
      if (subtaskId === "") return refused("invalid-argument", "subtaskId must not be empty");
      const ledger = await readLedgerSerialized(deps.ledgerPath());
      const record = ledger.subtasks[subtaskId];
      if (record === void 0) return refused("subtask-not-found", "no subtask with id " + subtaskId);
      let text = "";
      try {
        text = await deps.gateway().lastAssistantText(record.sessionId);
      } catch (error) {
        return refused("session-read-failed", messageOf(error), { subtaskId, sessionId: record.sessionId });
      }
      const report = parseReport(text);
      if (report === void 0) {
        return json({ state: "failed", reason: "no structured report", subtaskId, sessionId: record.sessionId });
      }
      await updateLedger(deps.ledgerPath(), (current) => {
        const target = current.subtasks[subtaskId];
        if (target === void 0) return;
        target.result = report;
        target.state = "done";
        target.lastActivityAt = Date.now();
      });
      return json({ state: "done", subtaskId, sessionId: record.sessionId, report });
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
    const face = service(ctx, "typertGateway");
    if (face === void 0 || typeof face.invoke !== "function") {
      throw new Error("the typertGateway service is not available in this deployment; boss tools need it to drive another workspace");
    }
    return new BossGateway(face, currentPeer());
  };
  const deps = {
    config: () => config,
    gateway,
    ledgerPath: () => defaultLedgerPath()
  };
  const registry = service(ctx, "tools");
  if (registry === void 0 || typeof registry.register !== "function") {
    throw new Error("the tools registry is not available; boss tools cannot be registered");
  }
  for (const definition of buildBossTools(deps)) registry.register(definition);
}
export {
  BOSS_TOOL_NAMES,
  BossGateway,
  apply,
  buildBossTools,
  buildTaskBook,
  defaultLedgerPath,
  inject,
  name,
  readLedger,
  sessionTitle,
  updateLedger,
  writeLedger
};
