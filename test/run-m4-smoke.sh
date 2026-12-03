#!/bin/bash
# Run the M4 smoke as TWO dsh processes:
#   PHASE watchdog  pollSeconds: 3  -> a timer must notice what no tool call did
#   PHASE off       pollSeconds: 0  -> the timer must not exist at all
#
# Same reasoning as run-m1/2/3: a private DSH home (the task board takes an exclusive
# ledger lock) and scratch dirs under ./.smoke/m4. The live process is never touched.
set -u
REAL_HOME="${HOME}/.dsh"
REPO="$(cd "$(dirname "$0")/.." && pwd)"
SCRATCH="$REPO/.smoke/m4"

status=0
# watchdog: the timer notices what no tool call did
# health:   cycles/poll lines exist, and a throwing cycle becomes a watchdog-error
# stale:    a stale state file + a live subtask must raise restartSuspected
# off:      pollSeconds 0 -> no timer, and no false alarm
for phase in watchdog health stale off; do
  SMOKE_HOME="$SCRATCH/home-$phase"
  rm -rf "$SMOKE_HOME"
  mkdir -p "$SMOKE_HOME/storages" "$SMOKE_HOME/sessions" "$SMOKE_HOME/task-board" "$SMOKE_HOME/logs" "$SMOKE_HOME/boss-agent"
  for entry in profiles cache skills plugins doc scripts llm-deepseek AGENTS.md PLUGINS.md github.json pet.json secrets; do
    if [ -e "$REAL_HOME/$entry" ]; then ln -s "$REAL_HOME/$entry" "$SMOKE_HOME/$entry"; fi
  done
  if [ -e "$REAL_HOME/.credentials.yaml" ]; then
    cp "$REAL_HOME/.credentials.yaml" "$SMOKE_HOME/.credentials.yaml"
    chmod 600 "$SMOKE_HOME/.credentials.yaml"
  fi
  echo "=== M4 phase: $phase"
  # DSH_BOSS_AGENT_HOME keeps the plugin's OWN ledger/audit inside this phase home,
  # so a smoke never writes into the ledger the live process is using.
  ( cd "$REPO" && BOSS_SMOKE_M4_PHASE="$phase" BOSS_SMOKE_ROOT="$SCRATCH" DSH_HOME="$SMOKE_HOME" \
      DSH_BOSS_AGENT_HOME="$SMOKE_HOME/boss-agent" \
      dsh --profile web --patch "test/boss-m4-$phase.yml" --port 0 --no-open )
  code=$?
  echo "SMOKE_EXIT_${phase}=$code"
  if [ "$code" -ne 0 ]; then status=$code; fi
done
echo "scratch: $SCRATCH"
exit $status
