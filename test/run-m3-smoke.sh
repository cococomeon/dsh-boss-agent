#!/bin/bash
# Run the M3 capability smoke as TWO separate dsh processes, because the execution
# channel is configuration (and the runtime degradation must be observed from the
# normal configuration):
#   PHASE A  fallback: "none"  -> session channel, then a dead gateway degrades at
#                               dispatch time, plus inbox/finish/audit assertions
#   PHASE B  fallback: "board" -> the board channel by configuration
#
# Same reasoning as run-m1/run-m2: a private DSH home (the task board takes an
# exclusive ledger lock) and scratch dirs under ./.smoke/m3, never /tmp and never a
# product workspace. The live dsh web server on 3080 is never touched.
set -u
REAL_HOME="${HOME}/.dsh"
REPO="$(cd "$(dirname "$0")/.." && pwd)"
SCRATCH="$REPO/.smoke/m3"

status=0
for phase in session board; do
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
  echo "=== M3 phase: $phase"
  ( cd "$REPO" && BOSS_SMOKE_M3_PHASE="$phase" BOSS_SMOKE_ROOT="$SCRATCH" DSH_HOME="$SMOKE_HOME" \
      DSH_BOSS_AGENT_HOME="$SMOKE_HOME/boss-agent" \
      dsh --profile web --patch "test/boss-m3-$phase.yml" --port 0 --no-open )
  code=$?
  echo "SMOKE_EXIT_$phase=$code"
  if [ "$code" -ne 0 ]; then status=$code; fi
done
echo "scratch: $SCRATCH"
exit $status
