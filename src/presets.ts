/**
 * The two agent presets this plugin owns: `boss` and `boss-worker`.
 *
 * Registered from the plugin (declaration form A in the wiring memo), so the
 * deployment needs no extra profile row: `ctx.get('agentPresets').register(…)`
 * declares the preset and its composition at once, and the returned disposer is
 * the only way to undeclare it — the registry has no separate "undeclare" call,
 * and a second register() under a live id throws `Duplicate agent preset`.
 * That is why every disposer is handed to `ctx.effect`: an HMR remount must
 * release the id BEFORE the next generation asks for it again.
 *
 * The row lists are copied from the preset this machine actually runs
 * (`@deepseek-ai/dsh-web-app/presets/standard.patch.yml`), so a session composed
 * from them has a working tool surface rather than a decorative one. The boss
 * role's ONLY structural difference is that `@deepseek-ai/dsh-tool-fs` loses
 * `write`/`edit`: "boss schedules, never edits" is enforced by not mounting the
 * editing tools, not by prose in a prompt.
 *
 * @module dsh-boss-agent/presets
 */

/** The boss role's preset id. */
export const BOSS_PRESET_ID = 'boss'

/** The worker role's preset id. */
export const WORKER_PRESET_ID = 'boss-worker'

/** Presence of the boss tools a worker session must NOT see. */
export const BOSS_TOOL_NAMES = ['boss_dispatch', 'boss_status', 'boss_collect', 'boss_close'] as const

/** The preset registry face this module needs (structural: no SDK import). */
export interface PresetRegistryFace {
  register(definition: unknown): Promise<() => void>
  list?(): Promise<Array<{ id?: string; broken?: string }>>
}

/** One row of a preset composition. */
type PresetRow = Record<string, unknown>

/**
 * The shell rows, standing down on the platform that has no such shell.
 *
 * The standard preset spells this as a YAML `!!js` node. A row built in code has
 * no such node, and the registry only evaluates an actual `!!js` node — every
 * other value goes through `Boolean(value)`, so a plain string would disable the
 * row instead of conditionalising it. The platform is therefore decided here.
 */
function shellRow(): PresetRow[] {
  return [
    { id: 'tool-bash', name: '@deepseek-ai/dsh-tool-bash', disabled: process.platform === 'win32' },
    { id: 'tool-pwsh', name: '@deepseek-ai/dsh-tool-pwsh', disabled: process.platform !== 'win32' },
  ]
}

/**
 * The shared body of both roles.
 *
 * Every row here is copied from the standard preset this machine runs, with two
 * deliberate omissions: the plugin-manager/plugin-market rows (already disabled
 * there) and the delegation group — a boss dispatches through `boss_dispatch`,
 * and a worker must never fan out into yet another session tree.
 * @param persona - the role's persona prefix.
 * @param fsConfig - the tool-fs switches for this role.
 * @returns the composition rows.
 */
function commonRows(persona: string, fsConfig: Record<string, unknown>): PresetRow[] {
  return [
    { id: 'persona', name: '@deepseek-ai/dsh-persona', config: { prefix: persona } },
    { id: 'agent-instructions', name: '@deepseek-ai/dsh-agent-instructions', config: { maxBytes: 65536 } },
    { id: 'time-context', name: '@deepseek-ai/dsh-time-context' },
    ...shellRow(),
    { id: 'tool-fs', name: '@deepseek-ai/dsh-tool-fs', config: fsConfig },
    { id: 'tool-fs-search', name: '@deepseek-ai/dsh-tool-fs-search', config: { sampleOverCapGlobResults: false } },
    { id: 'tool-jobs', name: '@deepseek-ai/dsh-tool-jobs' },
    { id: 'tool-schedule', name: '@deepseek-ai/dsh-tool-schedule' },
    { id: 'skill-filesystem', name: '@deepseek-ai/dsh-skill-filesystem' },
    { id: 'tool-skill', name: '@deepseek-ai/dsh-tool-skill' },
    { id: 'command-goal', name: '@deepseek-ai/dsh-command-goal' },
    { id: 'tool-goal', name: '@deepseek-ai/dsh-tool-goal' },
    // Plan mode is deliberately NOT mounted: its row requires the full
    // plan-policy section text, and neither role plans instead of acting — the
    // boss schedules and the worker executes a task book that is already decided.
    {
      id: 'compaction',
      name: 'cordis:group',
      group: true,
      isolate: { compaction: true, toolResultPruner: true },
      config: [
        { id: 'compaction-basic', name: '@deepseek-ai/dsh-compaction-basic' },
        { id: 'command-compact', name: '@deepseek-ai/dsh-command-compact' },
        { id: 'tool-result-pruner', name: '@deepseek-ai/dsh-compaction-tool-result-pruner', config: { thresholdChars: 8192, headChars: 4096, tailChars: 1024 } },
      ],
    },
    { id: 'tool-todo', name: '@deepseek-ai/dsh-tool-todo', config: { allowParallelInProgress: true } },
    { id: 'tool-web', name: '@deepseek-ai/dsh-tool-web', config: { fetch: true, searchTimeoutMs: 60000 } },
    { id: 'present', name: '@deepseek-ai/dsh-tool-present' },
  ]
}

/** The boss role's persona. */
const BOSS_PERSONA = [
  'You are the boss agent of a DSH deployment: you plan, dispatch and review work that other sessions execute in OTHER workspaces.',
  'You do not edit code yourself — the file-editing tools are not mounted here on purpose.',
  'Every dispatched subtask must carry a self-contained task book, a declared boundary and an acceptance standard; read results back with boss_status and boss_collect, and never report a subtask as done without evidence.',
  'Every finding that changes what the user should do next reaches them through a message, not through silence.',
].join(' ')

/** The worker role's persona. */
const WORKER_PERSONA = [
  'You are a boss worker: you execute one dispatched subtask inside ONE workspace and you stay inside it.',
  'You cannot see the dispatcher\'s conversation — the task book you were given is your whole brief.',
  'You never ask the user directly: any blocker goes into the open field of your structured report.',
  'You never run git reset, git clean, git stash or any other command that discards work in progress, and you never cross into another workspace.',
].join(' ')

/**
 * The composition of the boss preset.
 * @returns the rows.
 */
export function bossComposition(): PresetRow[] {
  // Writing is what "the boss does not do the work" has to mean structurally.
  return commonRows(BOSS_PERSONA, { read: true, readImage: true, write: false, edit: false })
}

/**
 * The composition of the worker preset.
 *
 * Two package rows do the role split, and they must stay separate: the MASK row
 * removes the four boss host tools from the session's surface, while the TOOLS
 * row registers the worker's own two. Registered from this scope, they are
 * visible to worker sessions only — the boss session never sees boss_report.
 * @param workerMaskUrl - file URL of the tool-mask plugin.
 * @param workerToolsUrl - file URL of the worker-tools plugin.
 * @returns the rows.
 */
export function workerComposition(workerMaskUrl: string, workerToolsUrl: string): PresetRow[] {
  return [
    ...commonRows(WORKER_PERSONA, { read: true, readImage: true, write: true, edit: true }),
    { id: 'boss-worker-mask', name: workerMaskUrl },
    { id: 'boss-worker-tools', name: workerToolsUrl },
    // The direct ask tool stays unmounted for this role: a worker interrupts the
    // human only through boss_ask_parent, which the boss batches.
    { id: 'tool-ask-user', name: '@deepseek-ai/dsh-tool-ask-user', disabled: true },
  ]
}

/** What the registration attempt actually achieved. */
export interface PresetReport {
  at: number
  registered: Array<{ id: string; ok: boolean; reason?: string }>
  roster?: unknown
}

/**
 * Register both presets, tolerating a deployment that serves no roster.
 * @param input - the registry, the worker plugin URL and the disposal sink.
 * @returns the report, also meant to be written to the audit directory.
 */
export async function registerBossPresets(input: {
  registry: PresetRegistryFace | undefined
  workerMaskUrl: string
  workerToolsUrl: string
  onDispose(dispose: () => void): void
}): Promise<PresetReport> {
  const report: PresetReport = { at: Date.now(), registered: [] }
  const registry = input.registry
  if (registry === undefined || typeof registry.register !== 'function') {
    report.registered.push({ id: BOSS_PRESET_ID, ok: false, reason: 'no agentPresets service in this deployment' })
    report.registered.push({ id: WORKER_PRESET_ID, ok: false, reason: 'no agentPresets service in this deployment' })
    return report
  }
  const definitions: Array<{ id: string; name: string; description: string; order: number; plugins: PresetRow[] }> = [
    {
      id: BOSS_PRESET_ID,
      name: '老板模式',
      description: '只调度不下场：boss_* 派发/回读/收尾工具，文件写入工具不挂载。',
      order: 5,
      plugins: bossComposition(),
    },
    {
      id: WORKER_PRESET_ID,
      name: '老板-worker',
      description: '被派发的执行者：常规读写与命令工具，看不到 boss_* 派发工具。',
      order: 6,
      plugins: workerComposition(input.workerMaskUrl, input.workerToolsUrl),
    },
  ]
  for (const definition of definitions) {
    try {
      const dispose = await registry.register(definition)
      input.onDispose(dispose)
      report.registered.push({ id: definition.id, ok: true })
    } catch (error) {
      report.registered.push({ id: definition.id, ok: false, reason: messageOf(error) })
    }
  }
  if (typeof registry.list === 'function') {
    try {
      const rows = await registry.list()
      report.roster = rows
        .filter(row => row.id === BOSS_PRESET_ID || row.id === WORKER_PRESET_ID)
        .map(row => ({ id: row.id, broken: row.broken ?? null }))
    } catch (error) {
      report.roster = { readFailed: messageOf(error) }
    }
  }
  return report
}

/** The thrown value's message. */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
