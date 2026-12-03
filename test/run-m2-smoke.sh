#!/bin/bash
# Run the M2 capability smoke in a SEPARATE dsh process with its OWN DSH home.
#
# Same reasoning as test/run-m1-smoke.sh: the task board's host ledger takes an
# exclusive lock, so a second process sharing ~/.dsh cannot mount the board, and
# test cards must never land in the main board. Everything this run touches lives
# under ./.smoke/m2 (git-ignored) — never /tmp, never a product workspace.
# The live dsh web server on 3080 is never touched.
set -u
REAL_HOME="${HOME}/.dsh"
REPO="$(cd "$(dirname "$0")/.." && pwd)"
SCRATCH="$REPO/.smoke/m2"
SMOKE_HOME="$SCRATCH/home"

rm -rf "$SCRATCH"
mkdir -p "$SMOKE_HOME/storages" "$SMOKE_HOME/sessions" "$SMOKE_HOME/task-board" "$SMOKE_HOME/logs" "$SMOKE_HOME/boss-agent"

for entry in profiles cache skills plugins doc scripts llm-deepseek AGENTS.md PLUGINS.md github.json pet.json secrets; do
  if [ -e "$REAL_HOME/$entry" ]; then ln -s "$REAL_HOME/$entry" "$SMOKE_HOME/$entry"; fi
done
if [ -e "$REAL_HOME/.credentials.yaml" ]; then
  cp "$REAL_HOME/.credentials.yaml" "$SMOKE_HOME/.credentials.yaml"
  chmod 600 "$SMOKE_HOME/.credentials.yaml"
fi

cd "$REPO" || exit 1
BOSS_SMOKE_ROOT="$SCRATCH" DSH_HOME="$SMOKE_HOME" DSH_BOSS_AGENT_HOME="$SMOKE_HOME/boss-agent" \
  dsh --profile web --patch test/boss-m2-smoke.yml --port 0 --no-open
status=$?
echo "SMOKE_EXIT=$status"
echo "scratch: $SCRATCH"
exit $status
