/**
 * The `boss-worker` preset's tool mask.
 *
 * The boss tools are registered GLOBALLY by the plugin's profile row, so a
 * worker session would inherit them no matter which preset composed it. A preset
 * cannot fix that by omission, and `tools.restrict` refuses a context-global
 * call ("requires a scoped context (agent.ctx)"), so the mask has to be installed
 * per agent — this row listens for `agent/created` inside the preset's standing
 * scope and restricts that agent's own registry view. That is the same shape the
 * shipped 梁神 preset uses to page its tool catalog.
 *
 * Each name is denied individually: `restrict` throws when a name is not a known
 * global tool, and one missing tool (a deployment that disabled the boss row)
 * must not cost the worker the rest of the mask.
 *
 * @module dsh-boss-agent/preset-worker
 */
import { mkdir, readFile, writeFile, rename } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

/** Plugin name (the loader row's module identity). */
export const name = '@linxin666/dsh-boss-agent/preset-worker'

/**
 * Host tools a worker session must not see — everything this package registers
 * EXCEPT `boss_report` / `boss_ask_parent`, which the worker-tools row adds.
 *
 * The list is exhaustive on purpose. Leaving a name out is not a cosmetic slip:
 * a worker that can see `boss_answer` can answer its own question, and one that
 * sees `boss_inbox` reads every other worker's questions. The M2 smoke asserts
 * the resulting surface is exactly two boss_* names, so a new host tool must be
 * added here (and to that assertion) in the same change.
 */
const DENIED = [
  'boss_dispatch',
  'boss_status',
  'boss_collect',
  'boss_close',
  'boss_answer',
  'boss_inbox',
  'boss_summary',
  'boss_finish',
  'boss_watch',
  'boss_health',
]

/** Audit file recording which session the mask was installed for. */
function auditPath(): string {
  // Same store as everything else, including the test seam: a smoke must not write
  // the mask audit of a throwaway process into the live one.
  const override = process.env.DSH_BOSS_AGENT_HOME
  if (override !== undefined && override !== '') return join(override, 'worker-tool-mask.json')
  return join(homedir(), '.dsh', 'boss-agent', 'worker-tool-mask.json')
}

/** Append one audit entry, keeping the file small. */
async function audit(entry: Record<string, unknown>): Promise<void> {
  const path = auditPath()
  try {
    await mkdir(dirname(path), { recursive: true })
    let rows: unknown[] = []
    try {
      const parsed = JSON.parse(await readFile(path, 'utf8'))
      if (Array.isArray(parsed)) rows = parsed
    } catch {
      rows = []
    }
    rows.push(entry)
    const kept = rows.slice(-50)
    const temp = path + '.tmp-' + process.pid
    await writeFile(temp, JSON.stringify(kept, null, 2) + '\n', 'utf8')
    await rename(temp, path)
  } catch {
    // The audit file is evidence, never a reason to break a session's mount.
  }
}

/**
 * Mount the mask.
 * @param ctx - the preset's standing scope context.
 */
export function apply(ctx: unknown): void {
  const context = ctx as {
    on?(event: string, listener: (payload: unknown) => void): unknown
    get?(name: string): unknown
  }
  if (typeof context.on !== 'function') return
  context.on('agent/created', payload => {
    const agent = (payload as { agent?: { id?: string; ctx?: { tools?: { restrict?: (filter: { deny: string[] }) => () => void } } } })?.agent
    const restrict = agent?.ctx?.tools?.restrict
    if (agent === undefined || typeof restrict !== 'function') {
      void audit({ at: Date.now(), sessionId: agent?.id ?? null, denied: [], note: 'agent ctx exposes no tools.restrict; nothing masked' })
      return
    }
    const denied: string[] = []
    const failed: string[] = []
    for (const toolName of DENIED) {
      try {
        agent.ctx!.tools!.restrict!({ deny: [toolName] })
        denied.push(toolName)
      } catch {
        failed.push(toolName)
      }
    }
    void audit({
      at: Date.now(),
      sessionId: agent.id ?? null,
      preset: 'boss-worker',
      denied,
      ...(failed.length === 0 ? {} : { notRegisteredHere: failed }),
    })
  })
}
