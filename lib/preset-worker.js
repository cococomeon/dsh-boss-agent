// src/preset-worker.ts
import { mkdir, readFile, writeFile, rename } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
var name = "@linxin666/dsh-boss-agent/preset-worker";
var DENIED = [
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
function auditPath() {
  const override = process.env.DSH_BOSS_AGENT_HOME;
  if (override !== void 0 && override !== "") return join(override, "worker-tool-mask.json");
  return join(homedir(), ".dsh", "boss-agent", "worker-tool-mask.json");
}
async function audit(entry) {
  const path = auditPath();
  try {
    await mkdir(dirname(path), { recursive: true });
    let rows = [];
    try {
      const parsed = JSON.parse(await readFile(path, "utf8"));
      if (Array.isArray(parsed)) rows = parsed;
    } catch {
      rows = [];
    }
    rows.push(entry);
    const kept = rows.slice(-50);
    const temp = path + ".tmp-" + process.pid;
    await writeFile(temp, JSON.stringify(kept, null, 2) + "\n", "utf8");
    await rename(temp, path);
  } catch {
  }
}
function apply(ctx) {
  const context = ctx;
  if (typeof context.on !== "function") return;
  context.on("agent/created", (payload) => {
    const agent = payload?.agent;
    const restrict = agent?.ctx?.tools?.restrict;
    if (agent === void 0 || typeof restrict !== "function") {
      void audit({ at: Date.now(), sessionId: agent?.id ?? null, denied: [], note: "agent ctx exposes no tools.restrict; nothing masked" });
      return;
    }
    const denied = [];
    const failed = [];
    for (const toolName of DENIED) {
      try {
        agent.ctx.tools.restrict({ deny: [toolName] });
        denied.push(toolName);
      } catch {
        failed.push(toolName);
      }
    }
    void audit({
      at: Date.now(),
      sessionId: agent.id ?? null,
      preset: "boss-worker",
      denied,
      ...failed.length === 0 ? {} : { notRegisteredHere: failed }
    });
  });
}
export {
  apply,
  name
};
