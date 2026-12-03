#!/bin/bash
# Run the M1 capability smoke in a SEPARATE dsh process with its OWN DSH home.
#
# A private home is what makes the board evidence honest: the task board's host
# ledger takes an exclusive file lock, so a second process sharing ~/.dsh cannot
# mount the board at all ("task-board ledger is already owned by process ..."),
# and writing test cards into the MAIN board is exactly what the task forbids.
# Nothing under ~/.dsh is modified: profiles/cache/skills are symlinked read-only,
# credentials are COPIED (a write through a symlink would hit the real file).
#
# Everything the run touches lives under ./.smoke (git-ignored), never in /tmp and
# never in a product workspace. The live dsh web server on 3080 is never touched.
set -u
REAL_HOME="${HOME}/.dsh"
REPO="$(cd "$(dirname "$0")/.." && pwd)"
SCRATCH="$REPO/.smoke"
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
BOSS_SMOKE_ROOT="$SCRATCH" DSH_HOME="$SMOKE_HOME" dsh --profile web --patch test/boss-m1-smoke.yml --port 0 --no-open
status=$?
echo "SMOKE_EXIT=$status"
echo "scratch: $SCRATCH"
exit $status
