// src/worker-tools.ts
import { defineTool } from "@deepseek-ai/dsh-tools";

// src/ledger.ts
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
function defaultLedgerPath(home = homedir()) {
  const override = process.env.DSH_BOSS_AGENT_HOME;
  if (override !== void 0 && override !== "") return join(override, "ledger.json");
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

// src/questions.ts
function subtaskBySession(ledger, sessionId) {
  for (const [subtaskId, record] of Object.entries(ledger.subtasks ?? {})) {
    if (record?.sessionId === sessionId) return { subtaskId, record };
  }
  return void 0;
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

// src/worker-tools.ts
var name = "@linxin666/dsh-boss-agent/worker-tools";
var inject = ["tools"];
var WORKER_TOOL_NAMES = ["boss_report", "boss_ask_parent"];
function boardOf(host) {
  return typeof host.board === "function" ? host.board() : host.board;
}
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
function callingSessionId(exec) {
  const agent = exec?.agent;
  const id = agent?.session?.id ?? agent?.session?.header?.id ?? agent?.id;
  return typeof id === "string" ? id : "";
}
function service(ctx, serviceName) {
  try {
    const value = ctx.get(serviceName);
    return value === void 0 ? void 0 : value;
  } catch {
    return void 0;
  }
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
    return { ok: false, sessionId, value: refused("session-not-identified", "this tool must run inside a worker session; no session id was available") };
  }
  const host = deps.host();
  if (host === void 0 || typeof host.gateway !== "function" || typeof host.ledgerPath !== "string") {
    return { ok: false, sessionId, value: refused("host-unavailable", "the dsh-boss-agent host row is not mounted in this deployment, so the subtask cannot be reached") };
  }
  const ledger = await readLedgerSerialized(host.ledgerPath);
  const found = subtaskBySession(ledger, sessionId);
  if (found === void 0) {
    return {
      ok: false,
      sessionId,
      value: refused("subtask-not-found", "session " + sessionId + " is not a boss subtask in " + host.ledgerPath + "; this tool only serves sessions the boss dispatched")
    };
  }
  if (found.record.yielded !== void 0) {
    return {
      ok: false,
      sessionId,
      value: refused("yielded", "subtask " + found.subtaskId + " was taken over by " + found.record.yielded.by + " at " + new Date(found.record.yielded.at).toISOString() + ", so the boss agent no longer accepts reports for it", { subtaskId: found.subtaskId })
    };
  }
  return { ok: true, host, sessionId, subtaskId: found.subtaskId };
}
function buildReportTool(deps) {
  return defineTool({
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
    output: { schema: { type: "json" }, render: renderJson },
    async execute(args, exec) {
      const summary = String(args.summary ?? "").trim();
      if (summary === "") return refused("invalid-argument", "summary must not be empty");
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
          boardWarning = "board-settle-failed: " + messageOf(error) + " (the report itself is stored)";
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
      return json({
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
  return defineTool({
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
    output: { schema: { type: "json" }, render: renderJson },
    async execute(args, exec) {
      const text = String(args.question ?? "").trim();
      if (text === "") return refused("invalid-argument", "question must not be empty");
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
        const reason = messageOf(error);
        await resolved.host.gateway().prompt(
          resolved.sessionId,
          "\u3010dsh-boss-agent\u3011\u95EE\u9898\u767B\u8BB0\u5931\u8D25\uFF08" + reason + "\uFF09\uFF0C\u6240\u4EE5\u5B83\u4E0D\u4F1A\u51FA\u73B0\u5728 boss \u7684 inbox \u91CC\u3002\u8BF7\u628A\u5B83\u5199\u8FDB\u56DE\u62A5\u7684 open \u5B57\u6BB5\uFF0C\u6216\u91CD\u65B0\u8C03\u7528 boss_ask_parent\u3002\u95EE\u9898\u539F\u6587\uFF1A\n" + text
        ).catch(() => void 0);
        return refused("ledger-write-failed", reason, { question: text, deliveredAsMessage: true });
      }
      if (resolved.host.auditDir !== void 0) {
        void appendAudit(resolved.host.auditDir, "ask", {
          subtaskId: resolved.subtaskId,
          sessionId: resolved.sessionId,
          actor: "boss-worker",
          detail: { questionId: question.id, question: text, options: question.options, context: question.context }
        });
      }
      return json({
        ok: true,
        subtaskId: resolved.subtaskId,
        questionId: question.id,
        state: "waiting_answer",
        note: "Recorded. The boss sees it in boss_inbox; keep working or report \u2014 this turn is not blocked."
      });
    }
  });
}
function apply(ctx) {
  const deps = { host: () => service(ctx, "bossAgent") };
  const tools = buildWorkerTools(deps);
  const register = (registry) => {
    if (registry === void 0 || typeof registry.register !== "function") return;
    for (const definition of tools) registry.register(definition);
  };
  const status = service(ctx, "tools");
  if (status !== void 0) {
    register(status);
    return;
  }
  const inject2 = ctx.inject;
  if (typeof inject2 === "function") {
    ;
    ctx.inject(["tools"], (scoped) => {
      register(service(scoped ?? ctx, "tools"));
      return () => void 0;
    });
  }
}
export {
  WORKER_TOOL_NAMES,
  apply,
  buildWorkerTools,
  callingSessionId,
  inject,
  name
};
