#!/bin/bash
# Read-only liveness audit of a REAL boss task.
#
# It copies the ledger and the six sessions into a private home and runs the
# judgement matrix there, so the live data is never opened for writing and the
# live process is never disturbed. Config windows mirror the live row
# (stallMinutes 15, waitingMinutes default 30).
set -u
REAL_HOME="${HOME}/.dsh"
REPO="$(cd "$(dirname "$0")/.." && pwd)"
SCRATCH="$REPO/.smoke/m4/audit"
TASKKEY="${BOSS_AUDIT_TASKKEY:-bt-20261203-wzlb-vuln}"

rm -rf "$SCRATCH"
mkdir -p "$SCRATCH/sessions" "$SCRATCH/boss-agent" "$SCRATCH/task-board" "$SCRATCH/storages" "$SCRATCH/logs"
for entry in profiles cache skills plugins doc scripts llm-deepseek AGENTS.md PLUGINS.md github.json pet.json secrets; do
  if [ -e "$REAL_HOME/$entry" ]; then ln -s "$REAL_HOME/$entry" "$SCRATCH/$entry"; fi
done
if [ -e "$REAL_HOME/.credentials.yaml" ]; then cp "$REAL_HOME/.credentials.yaml" "$SCRATCH/.credentials.yaml"; chmod 600 "$SCRATCH/.credentials.yaml"; fi

cp "$REAL_HOME/boss-agent/ledger.json" "$SCRATCH/boss-agent/ledger.json"

# Copy only the sessions that belong to this task (plus their per-workspace roots).
node -e '
const fs = require("node:fs"), path = require("node:path")
const [home, dest, taskKey] = process.argv.slice(1)
const ledger = JSON.parse(fs.readFileSync(path.join(home, "boss-agent/ledger.json"), "utf8"))
const ids = Object.entries(ledger.subtasks || {}).filter(([, r]) => r && r.taskKey === taskKey).map(([, r]) => r.sessionId)
let copied = 0
for (const root of fs.readdirSync(path.join(home, "sessions"))) {
  for (const id of ids) {
    const source = path.join(home, "sessions", root, id)
    if (!fs.existsSync(source)) continue
    const target = path.join(dest, "sessions", root)
    fs.mkdirSync(target, { recursive: true })
    fs.cpSync(source, path.join(target, id), { recursive: true })
    copied += 1
  }
}
console.log("copied sessions: " + copied)
' "$REAL_HOME" "$SCRATCH" "$TASKKEY"

# The three round-2 subtasks were reported as waiting_answer / running; replay them
# that way to see what today's matrix would have decided. In-memory only.
FORCE='{"sub-a07ed4a8":"waiting_answer","sub-55f90aa6":"running","sub-2f5d437f":"running"}'

( cd "$REPO" && BOSS_AUDIT_TASKKEY="$TASKKEY" BOSS_AUDIT_FORCE_STATE="$FORCE" DSH_HOME="$SCRATCH" DSH_BOSS_AGENT_HOME="$SCRATCH/boss-agent" \
    dsh --profile web --patch "test/boss-m4-audit.yml" --port 0 --no-open )
code=$?
echo "AUDIT_EXIT=$code"
echo "scratch: $SCRATCH"
exit $code
