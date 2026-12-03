/**
 * The boss agent's tools (M0 dispatch/status/collect + M1 close).
 *
 * Deliberately thin: choose a workspace, snapshot it, mirror the dispatch onto
 * the task board, create a real session in it, pin the task book, then read the
 * child's own words back and diff the workspace against its baseline.
 *
 * @module dsh-boss-agent/tools
 */
import { join } from 'node:path'
import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { BossAgentConfig, ModelRoute } from './config.ts'
import { readBossModel, readFallback, readProduct, readStallMinutes, readSwitch, readWaitingMinutes } from './config.ts'
import { appendAudit } from './audit.ts'
import { turnClosed, type BossGateway, type SessionEvent } from './gateway.ts'
import { readAuditFile, readLedgerSerialized, updateLedger, writeAuditFile, type BossLedger, type BossTaskRecord, type CloseRecord, type SubtaskBaseline, type SubtaskRecord, type SubtaskState } from './ledger.ts'
import { openQuestions, questionView } from './questions.ts'
import { cardFacts, ensureWatchdog, projectParent, projectSubtask, runPoll, waitForChanges, watchdogHealth, type PollChange } from './watchdog.ts'
import { buildTaskBook, buildTaskCore, sessionTitle } from './prompt.ts'
import { BOSS_TAG, parentTag, type BoardBridge, type ToolRegistryFace } from './board.ts'
import { diffAgainstBaseline, insideBoundary, readGitState, type GitState } from './git.ts'
import { judgeWorkspace, selectWorkspace, type WorkspaceJudgment } from './selection.ts'

/** Registered tool names, in registration order. */
export const BOSS_TOOL_NAMES = [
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
] as const

/** Unconstrained JSON the tools return (their output schema is the JSON node). */
type Json = null | boolean | number | string | Json[] | { [key: string]: Json }

/** Model-facing JSON rendering shared by every tool. */
function renderJson(_args: unknown, value: unknown): { type: 'text'; text: string }[] {
  return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
}

/** Mark an already JSON-safe projection as the tool's canonical value. */
function json(value: unknown): Json {
  return value as Json
}

/** A domain refusal the model is expected to read and act on. */
function refused(code: string, message: string, extra?: Record<string, unknown>): Json {
  return json({ ok: false, code, message, ...extra })
}

/** The thrown value's message. */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Everything the tools need from the plugin. */
export interface BossToolDeps {
  /** The row's configuration, read per call so a reload is picked up. */
  config(): BossAgentConfig | undefined
  /** The session client, read per call (the Peer outlives every tool call). */
  gateway(): BossGateway
  /** Absolute ledger path. */
  ledgerPath(): string
  /** Directory holding the audit files beside the ledger. */
  auditDir(): string
  /** The task-board bridge. */
  board(): BoardBridge
  /** The tool registry, for the workspace guard's own judgment tool. */
  tools(): ToolRegistryFace | undefined
  /** Preset ids this plugin registered, or undefined when presets are off. */
  presetIds(): { worker: string } | undefined
}

/** Tail length the status tool reports. */
const OUTPUT_TAIL_CHARS = 2000

/** Path of one subtask's baseline audit file. */
function baselinePath(deps: BossToolDeps, subtaskId: string): string {
  return join(deps.auditDir(), 'baseline', subtaskId + '.json')
}

/** Read one subtask's recorded baseline path list. */
async function readBaseline(deps: BossToolDeps, subtaskId: string): Promise<string[] | undefined> {
  const stored = await readAuditFile<{ files?: unknown }>(baselinePath(deps, subtaskId))
  return Array.isArray(stored?.files) ? (stored!.files as unknown[]).filter((item): item is string => typeof item === 'string') : undefined
}

/** Route precedence: the call's own pin, then the product's, then the boss default. */
function resolveRoute(deps: BossToolDeps, product: string, pinned: ModelRoute | undefined): ModelRoute | undefined {
  if (pinned !== undefined) return pinned
  const configured = readProduct(deps.config(), product)?.model
  return configured ?? readBossModel(deps.config())
}

/** The model-facing projection of one ledger record. */
function subtaskView(subtaskId: string, record: SubtaskRecord): Record<string, unknown> {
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
    lastActivityAt: record.lastActivityAt,
    ...(record.cardId === undefined ? {} : { cardId: record.cardId }),
    ...(record.parentCardId === undefined ? {} : { parentCardId: record.parentCardId }),
    ...(record.agentPreset === undefined ? {} : { agentPreset: record.agentPreset }),
    ...(record.closed === undefined ? {} : { closed: record.closed }),
    ...(typeof record.result?.reason === 'string' ? { reason: record.result.reason } : {}),
  }
}

/** Derive one record's state from its session's newest events. */
function deriveState(
  record: SubtaskRecord,
  events: readonly SessionEvent[],
  stallMinutes: number,
  now: number,
): { state: SubtaskState; lastActivityAt: number } {
  const newestTime = events.reduce<number>((value, event) => Math.max(value, event.time), record.lastActivityAt)
  let state: SubtaskState = record.state
  if (state === 'running') {
    if (turnClosed(events)) state = 'done'
    else if (now - newestTime > stallMinutes * 60_000) state = 'stalled'
  }
  return { state, lastActivityAt: newestTime }
}

/** Parse the last fenced JSON block of one reply. */
function parseReport(text: string): Record<string, unknown> | undefined {
  const pattern = new RegExp('```(?:json)?\\s*\\n([\\s\\S]*?)```', 'gu')
  const blocks = [...text.matchAll(pattern)]
  for (let index = blocks.length - 1; index >= 0; index -= 1) {
    try {
      const parsed = JSON.parse(blocks[index][1])
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) return parsed as Record<string, unknown>
    } catch {
      // Not JSON: keep looking at the earlier blocks.
    }
  }
  return undefined
}

/**
 * Reverse-resolve the dispatch target to a registered Workspace.
 *
 * The lookup is a read of the LIVE registry through the gateway, so it creates
 * no Workspace, touches no storage file, and cannot race a concurrent registry
 * mutation the way parsing the on-disk store would.
 *
 * A directory that is not registered is NOT an error: the dispatch still runs
 * (with `cwd`), but the Session cannot be accounted to a Workspace, so the
 * caller is told exactly that through `warning` instead of a silent success.
 */
async function resolveRegistration(
  gateway: BossGateway,
  workspacePath: string,
): Promise<{ workspaceId?: string; warning?: string }> {
  try {
    const workspaceId = await gateway.resolveWorkspaceId(workspacePath)
    if (workspaceId !== undefined) return { workspaceId }
    return {
      warning: 'workspace-not-registered: ' + workspacePath + ' is not a registered DSH Workspace, so the child session is created with cwd and is NOT listed under any workspace in the GUI. Register the directory as a workspace (or pass a registered workspacePath) to make the session visible there.',
    }
  } catch (error) {
    return {
      warning: 'workspace-lookup-failed: could not read the workspace registry (' + messageOf(error) + '), so the child session is created with cwd and is NOT listed under any workspace in the GUI.',
    }
  }
}

/**
 * Whether one gateway error means "this deployment has no usable gateway".
 *
 * Only these degrade a dispatch to the board channel. A session/conflict or a
 * workspace-attach refusal is a business answer about THIS dispatch and keeps its
 * own handling — swallowing those as "gateway down" would hide a real bug.
 */
function isGatewayUnavailable(error: unknown): boolean {
  const code = String((error as { code?: unknown } | null)?.code ?? '')
  const haystack = (code + ' ' + messageOf(error)).toLowerCase()
  return [
    'service-unavailable',
    'method-unavailable',
    'invocation-unavailable',
    'context-unavailable',
    'definition-unavailable',
    'lookup-unavailable',
    'uplink-overflow',
    'peer-disposed',
    'econnrefused',
    'econnreset',
    'not available',
    'timed out',
  ].some(needle => haystack.includes(needle))
}

/** What one board-driven card says about its subtask. */
/** One subtask's post-hoc guardrails: boundary diff and branch check. */
interface Verification {
  boundary?: {
    checked: boolean
    added: string[]
    violations: string[]
    cleared: number
    note?: string
  }
  branch?: {
    expected: string
    actual: string
    match: boolean
  }
  warnings: string[]
}

/**
 * Judge a finished (or still running) subtask against the promises made at
 * dispatch time: the baseline diff and the recorded branch.
 *
 * The baseline lives in an audit file, not the ledger, because a workspace here
 * carries hundreds of in-flight paths and copying them into the ledger would make
 * every ledger write proportional to that.
 * @param deps - tool dependencies.
 * @param subtaskId - the subtask being judged.
 * @param record - its ledger record.
 * @returns the reports plus the warnings a caller must surface.
 */
async function verifySubtask(deps: BossToolDeps, subtaskId: string, record: SubtaskRecord): Promise<Verification> {
  const config = deps.config()
  const warnings: string[] = []
  const verification: Verification = { warnings }
  const baselineList = await readBaseline(deps, subtaskId)
  let current: GitState | undefined

  if (readSwitch(config, 'boundaryCheck')) {
    if (baselineList === undefined) {
      verification.boundary = { checked: false, added: [], violations: [], cleared: 0, note: 'no baseline audit file for this subtask, so the diff could not be computed' }
      warnings.push('boundary-unchecked: the dispatch recorded no baseline path list for ' + subtaskId)
    } else {
      current = await readGitState(record.workspacePath)
      const diff = diffAgainstBaseline(baselineList, current)
      const boundary = record.boundary ?? []
      const violations = boundary.length === 0
        ? []
        : diff.added.filter(path => !insideBoundary(path, boundary))
      const notes: string[] = []
      if (diff.note !== undefined) notes.push(diff.note)
      if (boundary.length === 0 && diff.added.length > 0) notes.push('no boundary was declared, so out-of-boundary cannot be judged')
      verification.boundary = {
        checked: diff.checked,
        added: diff.added,
        violations,
        cleared: diff.cleared.length,
        ...(notes.length === 0 ? {} : { note: notes.join('; ') }),
      }
      if (violations.length > 0) {
        warnings.push('boundary-violation: ' + violations.length + ' new change(s) fall outside the declared boundary: ' + violations.slice(0, 5).join(', '))
      }
      if (!diff.checked && diff.note !== undefined) warnings.push('boundary-unchecked: ' + diff.note)
    }
  }

  if (record.branch !== '') {
    const state = current ?? await readGitState(record.workspacePath)
    if (state.branch !== '') {
      const match = state.branch === record.branch
      verification.branch = { expected: record.branch, actual: state.branch, match }
      if (!match) {
        warnings.push('branch-mismatch: dispatched on "' + record.branch + '" but ' + record.workspacePath + ' is now on "' + state.branch + '"')
      }
    } else {
      warnings.push('branch-unreadable: could not read the current branch of ' + record.workspacePath + (state.reason === undefined ? '' : ' (' + state.reason + ')'))
    }
  }
  return verification
}

/**
 * Settle one subtask onto the task board exactly once.
 * @param deps - tool dependencies.
 * @param exec - the calling tool's run context.
 * @param subtaskId - the subtask to settle.
 * @param record - its ledger record.
 * @param outcome - the verdict.
 * @param summary - one-line note.
 * @returns the warning to surface, when the board refused or is absent.
 */
async function settleCard(
  deps: BossToolDeps,
  exec: unknown,
  subtaskId: string,
  record: SubtaskRecord,
  outcome: 'succeeded' | 'failed',
  summary: string,
): Promise<{ warning?: string; settled: boolean }> {
  if (!readSwitch(deps.config(), 'boardMirror')) return { settled: false }
  if (record.cardId === undefined || record.cardId === '') return { settled: false }
  if (record.settled !== undefined) return { settled: true }
  const write = await deps.board().recordOutcome(exec, record.cardId, outcome, summary)
  if (!write.ok) return { warning: write.warning, settled: false }
  await updateLedger(deps.ledgerPath(), ledger => {
    const target = ledger.subtasks[subtaskId]
    if (target === undefined) return
    target.settled = { at: Date.now(), outcome, cardId: record.cardId }
  })
  return { settled: true }
}

/**
 * Serialize the "resolve or create this task's parent card" step per taskKey.
 *
 * Concurrent dispatches for one task are the normal M2 case (several products at
 * once), and two of them racing the ledger read would each create a parent card —
 * the board would then hold two roots for one task. The lock is in-process and
 * keyed by taskKey; it covers only the decision, so the session work still runs
 * in parallel afterwards.
 */
const taskLocks = new Map<string, Promise<unknown>>()

async function withTaskLock<T>(taskKey: string, operation: () => Promise<T>): Promise<T> {
  const previous = taskLocks.get(taskKey) ?? Promise.resolve()
  const run = previous.then(operation, operation)
  // The chain never rejects, so the next dispatch joins behind this one either
  // way; the map holds one settled promise per taskKey, which is bounded by the
  // number of tasks this process ever dispatches.
  taskLocks.set(taskKey, run.catch(() => undefined))
  return run
}

/** A short title for one dispatch. */
function goalHead(goal: string, max = 60): string {
  const flat = goal.replace(/\s+/gu, ' ').trim()
  return flat.length <= max ? flat : flat.slice(0, max - 3) + '...'
}

/** The model-facing projection of one judgment. */
function judgmentView(judgment: WorkspaceJudgment): Record<string, unknown> {
  return {
    path: judgment.path,
    exists: judgment.exists,
    registered: judgment.registered,
    occupied: judgment.occupied,
    ...(judgment.owner === undefined || judgment.owner === null ? {} : { owner: judgment.owner }),
    usable: judgment.usable,
    ...(judgment.reason === undefined ? {} : { reason: judgment.reason }),
    judgedBy: judgment.judgedBy,
  }
}

/** Build every boss tool bound to one plugin instance. */
export function buildBossTools(deps: BossToolDeps): ToolDefinition[] {
  return [
    buildDispatchTool(deps),
    buildStatusTool(deps),
    buildCollectTool(deps),
    buildCloseTool(deps),
    buildAnswerTool(deps),
    buildInboxTool(deps),
    buildSummaryTool(deps),
    buildFinishTool(deps),
    buildWatchTool(deps),
    buildHealthTool(deps),
  ]
}



/** The watchdog summary every reader needs: cheap, and impossible to forget. */
async function healthSummary(deps: BossToolDeps, ledger: BossLedger): Promise<Record<string, unknown>> {
  const nonTerminal = Object.values(ledger.subtasks ?? {})
    .filter(record => record !== undefined && !['done', 'failed', 'blocked', 'yielded'].includes(record.state)).length
  const health = await watchdogHealth(deps, nonTerminal)
  return {
    pollSeconds: health.pollSeconds,
    watchdogStarted: health.watchdogStarted,
    cycles: health.cycles,
    lastPollAgoMs: health.lastPollAgoMs ?? null,
    ...(health.lastError === undefined ? {} : { lastError: health.lastError }),
    restartSuspected: health.restartSuspected,
    ...(health.restartReasons.length === 0 ? {} : { restartReasons: health.restartReasons }),
  }
}

/** Start the timer if this process has none; never let that break a tool call. */
function ensureWatchdogFor(deps: BossToolDeps, exec: unknown): ReturnType<typeof ensureWatchdog> {
  try {
    return ensureWatchdog(deps, exec, (error: unknown) => {
      console.warn('[dsh-boss-agent] watchdog cycle failed: ' + messageOf(error))
    })
  } catch (error) {
    console.warn('[dsh-boss-agent] watchdog could not be started: ' + messageOf(error))
    return undefined
  }
}

/**
 * Run one judgement pass for a tool call.
 *
 * Deliberately a thin wrapper over {@link runPoll}: the watchdog timer, boss_watch
 * and every read-only tool must apply EXACTLY the same matrix, so there is one
 * implementation and no second opinion.
 * @param deps - tool dependencies.
 * @param exec - the calling tool run context.
 * @returns the ledger after the pass plus what changed.
 */
async function refreshLedger(
  deps: BossToolDeps,
  exec: unknown,
): Promise<{ ledger: BossLedger; flipped: string[]; yielded: string[]; notes: string[]; changed: PollChange[]; warnings: string[] }> {
  ensureWatchdogFor(deps, exec)
  const report = await runPoll(deps, exec, { source: 'tool' })
  return { ledger: report.ledger, flipped: report.flipped, yielded: report.yielded, notes: report.notes, changed: report.changed, warnings: report.warnings }
}

function buildDispatchTool(deps: BossToolDeps): ToolDefinition {
  return defineTool({
    name: 'boss_dispatch',
    description: [
      'Dispatch a subtask into ANOTHER workspace by creating a real DSH session in it.',
      'Walks products.<product>.workspaces in order and takes the FIRST candidate that exists and is not occupied by another session (judged by workspace_guard_check); an explicit workspacePath is judged alone and refused when occupied. When no candidate is usable the call returns ok:false with every candidate reason instead of forcing one.',
      'Snapshots the workspace first (branch + changed-path digest, full list in an audit file), so boss_collect can diff the INCREMENT later. A workspace that is already dirty is normal here and never fails a dispatch.',
      'When boardMirror is on, resolves the boss TASK (taskKey) to its parent card — creating it if this is the first subtask of that task — and creates this subtask card UNDER it through the board parentId, so the board tree is parent (depth 0) -> subtask (depth 1). The subtask card is tagged "boss-parent:<id8>", pins the workspace and carries the task book as its prompt; the parent carries the whole task goal as its prompt. Cards are never run through the board: the boss-driven session is the only executor.',
      'Creates the child session under the boss-worker preset when presets are on, renames it, pins the route, and queues a self-contained 7-section task book.',
      'Returns { subtaskId, sessionId, workspaceId, workspacePath, branch, parentCardId, cardId, warning? }. Read progress with boss_status and the structured report with boss_collect.',
    ].join(' '),
    parameters: {
      product: { type: 'string', required: true, description: 'Product (or topic) key, used for config lookup and the session title.' },
      goal: { type: 'string', required: true, description: 'The task, written as a self-contained instruction for the child session.' },
      boundary: {
        type: 'array',
        items: { type: 'string' },
        description: 'Files, directories or globs the child must stay inside. Anything new outside them is reported as a boundary violation at collect time.',
      },
      acceptance: {
        type: 'array',
        items: { type: 'string' },
        description: 'How the child proves the work is done. Omitted: build/tests pass with evidence.',
      },
      workspacePath: { type: 'string', description: 'Absolute workspace path. Omitted: the first candidate for the product that is live and unoccupied.' },
      branch: { type: 'string', description: 'Branch already decided for this task. Omitted: the branch the workspace is on right now, recorded so collect can detect a switch.' },
      taskKey: { type: 'string', description: 'Boss task this subtask belongs to. Several dispatches with the same taskKey land on ONE parent card; omitted: a fresh key is generated for this dispatch alone.' },
      taskTitle: { type: 'string', description: 'Parent card title. Omitted: the goal head plus a suffix, deliberately different from the subtask card title.' },
      model: {
        type: 'object',
        additionalProperties: false,
        properties: {
          provider: { type: 'string', required: true, description: 'LLM provider id.' },
          model: { type: 'string', required: true, description: 'Model id.' },
        },
        description: 'Route for the child session. Omitted: products.<product>.model, else bossModel, else the session default.',
      },
    },
    output: {
      schema: { type: 'json' },
      render: renderJson,
    },
    async execute(args, exec) {
      const product = String(args.product ?? '').trim()
      const goal = String(args.goal ?? '').trim()
      if (product === '') return refused('invalid-argument', 'product must not be empty')
      if (goal === '') return refused('invalid-argument', 'goal must not be empty')
      const config = deps.config()
      const boundary = (Array.isArray(args.boundary) ? args.boundary as unknown[] : [])
        .filter((item): item is string => typeof item === 'string' && item.trim() !== '')
        .map(item => item.trim())
      const warnings: string[] = []

      const explicit = typeof args.workspacePath === 'string' ? args.workspacePath.trim() : ''
      const candidates = readProduct(config, product)?.workspaces ?? []
      const guardEnabled = readSwitch(config, 'guardEnabled')
      const selection = await selectWorkspace({
        candidates,
        ...(explicit === '' ? {} : { explicit }),
        judge: path => judgeWorkspace({ path, guardEnabled, tools: deps.tools, exec }),
      })
      if (!selection.ok) {
        return refused('workspace-blocked', selection.reason, {
          candidates: selection.judgments.map(judgmentView) as unknown as Json,
        })
      }
      const workspacePath = selection.path
      const chosen: WorkspaceJudgment = selection.judgment
      if (chosen.judgedBy === 'existence' && chosen.reason !== undefined) warnings.push(chosen.reason)

      // The branch is recorded either way: an explicit one is a promise the
      // child must keep, and the current one is what collect compares against.
      const branchArg = typeof args.branch === 'string' ? args.branch.trim() : ''
      const baselineState = await readGitState(workspacePath)
      const branch = branchArg !== '' ? branchArg : baselineState.branch

      // ---- execution channel ----------------------------------------------
      // `fallback: "board"` means this deployment has no usable gateway by design
      // (or the operator wants the board to own execution). A gateway that is
      // missing or refuses to start is the same situation discovered at runtime,
      // so it degrades the SAME way — and says so.
      const fallback = readFallback(config)
      let gateway: BossGateway | undefined
      let gatewayReason: string | undefined
      if (fallback !== 'board') {
        try {
          gateway = deps.gateway()
        } catch (error) {
          gatewayReason = messageOf(error)
        }
      }
      const autoFallback = fallback !== 'board' && gateway === undefined
      const boardMode = fallback === 'board' || autoFallback
      if (autoFallback) {
        warnings.push('gateway-unavailable: ' + (gatewayReason ?? 'the gateway service is not available') + ' — falling back to the task board (mode board-fallback)')
        void appendAudit(deps.auditDir(), 'fallback', { product, workspacePath, taskKey: '', mode: 'board-fallback', actor: 'boss-agent', detail: { reason: gatewayReason } })
      }
      if (boardMode && !readSwitch(config, 'boardMirror')) {
        return refused('fallback-needs-board', 'fallback=board needs boardMirror: without the task board there is no channel left to execute this subtask', { fallback, boardMirror: false })
      }
      const registration = gateway === undefined ? {} : await resolveRegistration(gateway, workspacePath)
      if (registration.warning !== undefined) warnings.push(registration.warning)
      const workspaceId = registration.workspaceId ?? chosen.workspaceId

      const pinned = args.model === undefined ? undefined : { provider: String(args.model.provider), model: String(args.model.model) }
      const route = resolveRoute(deps, product, pinned)
      const prompt = buildTaskBook({
        product,
        goal,
        workspacePath,
        ...(branch === '' ? {} : { branch }),
        ...(boundary.length === 0 ? {} : { boundary }),
        ...(args.acceptance === undefined ? {} : { acceptance: args.acceptance }),
      })
      const subtaskId = 'sub-' + crypto.randomUUID()
      const now = Date.now()
      const taskKeyArg = typeof args.taskKey === 'string' ? args.taskKey.trim() : ''
      // A caller that dispatches several subtasks for one job passes the same
      // taskKey and gets ONE parent; a caller that does not gets a fresh key, so
      // two unrelated dispatches never merge into one task by accident.
      const taskKey = taskKeyArg !== '' ? taskKeyArg : 'bt-' + crypto.randomUUID()
      const taskTitle = typeof args.taskTitle === 'string' ? args.taskTitle.trim() : ''

      // The baseline goes to disk BEFORE the child exists, so a fast child
      // cannot outrun its own snapshot.
      await writeAuditFile(baselinePath(deps, subtaskId), {
        subtaskId,
        product,
        workspacePath,
        branch,
        capturedAt: now,
        files: baselineState.files,
        ...(baselineState.reason === undefined ? {} : { reason: baselineState.reason }),
      })
      const baseline: SubtaskBaseline = {
        branch: baselineState.branch,
        dirtyFiles: baselineState.files.length,
        digest: baselineState.digest,
        sample: baselineState.files.slice(0, 10),
        capturedAt: now,
        ...(baselineState.reason === undefined ? {} : { reason: baselineState.reason }),
      }

      // One boss task -> one parent card, reused by every dispatch that names the
      // same taskKey. The parent is the board's ROOT of this task and the subtask
      // cards hang under it through the board's own parentId, so the board tree
      // (depth 0 -> depth 1) actually carries the structure instead of two
      // sibling roots that only share a tag.
      let parentCardId: string | undefined
      let parentCreated = false
      let cardId: string | undefined
      if (readSwitch(config, 'boardMirror')) {
        await withTaskLock(taskKey, async () => {
        const replay = await readLedgerSerialized(deps.ledgerPath())
        const knownTask = replay.tasks?.[taskKey]
        const reusable = knownTask?.parentCardId
        if (reusable !== undefined && reusable !== '') {
          const existing = await deps.board().readCard(exec, reusable)
          const alive = existing !== undefined && (existing as { ok?: unknown }).ok !== false
            && (existing as { task?: { archivedAt?: unknown } }).task?.archivedAt === undefined
          if (alive) {
            parentCardId = reusable
          } else {
            warnings.push('parent-card-unavailable: the recorded parent card ' + reusable + ' for task ' + taskKey + ' is gone or archived, so a new one was created.')
          }
        }
        if (parentCardId === undefined) {
          const title = taskTitle !== '' ? taskTitle : '[boss] ' + product + ': ' + goalHead(goal, 40) + '（整体任务）'
          const parent = await deps.board().createCard(exec, {
            title,
            description: '这次 boss 任务的整体目标（taskKey ' + taskKey + '）。子任务卡挂在这张卡下面，看板的父子关系就是这次任务的结构。',
            // The parent carries the WHOLE task, not a copy of one subtask: an
            // empty prompt would make it a title-only stub with no context, and a
            // copy of the child prompt would make it a duplicate card.
            prompt: buildTaskCore({ taskKey, title, product, goal }),
            tags: [{ name: BOSS_TAG }],
          })
          if (parent.ok) {
            parentCardId = parent.cardId
            parentCreated = true
          } else if (parent.warning !== undefined) warnings.push(parent.warning)
        }

        const child = await deps.board().createCard(exec, {
          title: '[boss] ' + product + ': ' + goalHead(goal),
          description: '由 dsh-boss-agent 派发的子任务 ' + subtaskId + '；会话见账本，工作区 ' + workspacePath,
          prompt,
          ...(parentCardId === undefined ? {} : { parentId: parentCardId }),
          ...(workspaceId === undefined ? {} : { workspaceId }),
          ...(route === undefined ? {} : { model: route.provider + '/' + route.model }),
          tags: [
            { name: BOSS_TAG },
            ...(parentCardId === undefined ? [] : [{ name: parentTag(parentCardId) }]),
          ],
        })
        if (child.ok) {
          cardId = child.cardId
          // First projection: the card says what the boss side thinks from the very
          // first moment, so "ledger running / card todo" is never ambiguous.
          const tag = await projectSubtask(deps, exec, { cardId }, 'running')
          if (tag !== undefined) warnings.push(tag)
          if (parentCardId !== undefined) {
            const parentTag = await projectParent(deps, exec, await readLedgerSerialized(deps.ledgerPath()), taskKey)
            if (parentTag !== undefined) warnings.push(parentTag)
          }
        }
        else if (child.warning !== undefined) warnings.push(child.warning)

        // The parent link is durable BEFORE the lock is released: the ledger write
        // that stores the subtask record happens far below, and a sibling dispatch
        // waiting on this lock would otherwise read "no task yet" and build a
        // second parent card for the same task.
        if (parentCardId !== undefined) {
          await updateLedger(deps.ledgerPath(), ledger => {
            const existing = ledger.tasks?.[taskKey]
            ledger.tasks = ledger.tasks ?? {}
            ledger.tasks[taskKey] = {
              taskKey,
              title: existing?.title ?? (taskTitle !== '' ? taskTitle : '[boss] ' + product + ': ' + goalHead(goal, 40) + '（整体任务）'),
              goal: existing?.goal ?? goal,
              product: existing?.product ?? product,
              parentCardId,
              createdAt: existing?.createdAt ?? now,
              updatedAt: Date.now(),
              subtaskIds: existing?.subtaskIds ?? [],
            }
          })
        }
        })
      }

      /**
       * Finish this dispatch on the board channel: the board executes the card and
       * this plugin never creates a session. Reached three ways — configured
       * `fallback: "board"`, a gateway service that is missing at pre-flight, or a
       * gateway that fails at create time — and every one of them says which.
       */
      const finishOnBoard = async (reason: string): Promise<Json> => {
        const run = cardId === undefined
          ? { ok: false, warning: 'fallback-without-card: the task board refused to create the subtask card, so there is nothing to execute' }
          : await deps.board().runCard(exec, cardId)
        if (run.warning !== undefined) warnings.push(run.warning)
        const record: SubtaskRecord = {
          product,
          goal,
          workspacePath,
          workspaceId: workspaceId ?? '',
          branch,
          sessionId: '',
          state: run.ok ? 'running' : 'blocked',
          createdAt: now,
          lastActivityAt: now,
          baseline,
          result: run.ok ? {} : { reason: run.warning ?? 'the board refused to run the card' },
          prompt,
          taskKey,
          mode: 'board-fallback',
          ...(parentCardId === undefined ? {} : { parentCardId }),
          ...(cardId === undefined ? {} : { cardId }),
          ...(boundary.length === 0 ? {} : { boundary }),
          ...(warnings.length === 0 ? {} : { warnings }),
        }
        await updateLedger(deps.ledgerPath(), ledger => {
          ledger.subtasks[subtaskId] = record
          const existing = ledger.tasks?.[taskKey]
          ledger.tasks = ledger.tasks ?? {}
          ledger.tasks[taskKey] = {
            taskKey,
            title: existing?.title ?? (taskTitle !== '' ? taskTitle : '[boss] ' + product + ': ' + goalHead(goal, 40) + '（整体任务）'),
            goal: existing?.goal ?? goal,
            product: existing?.product ?? product,
            ...(parentCardId === undefined
              ? (existing?.parentCardId === undefined ? {} : { parentCardId: existing.parentCardId })
              : { parentCardId }),
            createdAt: existing?.createdAt ?? now,
            updatedAt: now,
            subtaskIds: [...(existing?.subtaskIds ?? []), subtaskId],
          }
        })
        void appendAudit(deps.auditDir(), 'dispatch', {
          subtaskId,
          taskKey,
          product,
          workspacePath,
          cardId,
          actor: 'boss-agent',
          mode: 'board-fallback',
          detail: { reason, boardRun: run.ok, warnings },
        })
        if (reason !== 'configured fallback=board') warnings.unshift('board-fallback: ' + reason)
        // The runtime degrade is exactly the case an operator must be able to
        // find afterwards, so it gets its own audit line whichever way it happened.
        if (reason !== 'configured fallback=board') {
          void appendAudit(deps.auditDir(), 'fallback', {
            product,
            workspacePath,
            actor: 'boss-agent',
            mode: 'board-fallback',
            detail: { reason },
          })
        }
        return json({
          ok: run.ok,
          mode: 'board-fallback',
          subtaskId,
          sessionId: '',
          workspaceId: workspaceId ?? '',
          workspacePath,
          branch,
          baseline: { dirtyFiles: baseline.dirtyFiles, digest: baseline.digest, sample: baseline.sample },
          taskKey,
          ...(parentCardId === undefined ? {} : { parentCardId }),
          ...(cardId === undefined ? {} : { cardId }),
          ...(warnings.length === 0 ? {} : { warning: warnings.join(' | ') }),
          note: run.ok
            ? 'The task board executes this card with its own cascade. No session was created by dsh-boss-agent; read it with boss_status/boss_collect, which read the card.'
            : 'The card exists but the board refused to run it; see warning.',
        })
      }

      if (boardMode) {
        return await finishOnBoard(autoFallback
          ? 'gateway-unavailable: ' + (gatewayReason ?? 'the gateway service is not available')
          : 'configured fallback=board')
      }

      const presetId = readSwitch(config, 'presets') ? deps.presetIds()?.worker : undefined

      let sessionId: string
      let effectiveWorkspaceId = workspaceId
      const create = async (withPreset: boolean): Promise<string> => effectiveWorkspaceId === undefined
        ? await gateway.createSession({ cwd: workspacePath, ...(withPreset && presetId !== undefined ? { agentPreset: presetId } : {}) })
        : await gateway.createSession({ workspaceId: effectiveWorkspaceId, ...(withPreset && presetId !== undefined ? { agentPreset: presetId } : {}) })
      let presetUsed = presetId !== undefined
      try {
        sessionId = await create(true)
      } catch (error) {
        // An unregistered preset id would otherwise sink the whole dispatch:
        // retry once without it and say so.
        let retryError: unknown
        let retried = false
        try {
          if (presetId === undefined) throw error
          sessionId = await create(false)
          retried = true
          presetUsed = false
          warnings.push('agent-preset-unavailable: session/create refused preset "' + presetId + '" (' + messageOf(error) + '); the child runs on the deployment default, so it MAY see boss_* tools.')
        } catch (caught) {
          retryError = caught
        }
        if (!retried) {
          if (isGatewayUnavailable(error) || isGatewayUnavailable(retryError)) {
            return await finishOnBoard('gateway-unavailable-at-create: ' + messageOf(isGatewayUnavailable(error) ? error : retryError))
          }
          if (effectiveWorkspaceId === undefined) {
            const reason = messageOf(presetId === undefined ? error : retryError)
            // A card exists by now, so it must not be left sitting in todo as if
            // the work were still queued.
            if (cardId !== undefined) {
              await deps.board().recordOutcome(exec, cardId, 'failed', 'dispatch failed before a session existed: ' + reason)
            }
            return refused('session-create-failed', reason, { workspacePath, ...(cardId === undefined ? {} : { cardId }) })
          }
          // The registry named a Workspace the session controller would not take.
          warnings.push('workspace-attach-failed: session/create with workspaceId ' + effectiveWorkspaceId + ' failed (' + messageOf(retryError) + '); created with cwd instead, so the session is NOT listed under a workspace.')
          const lost = effectiveWorkspaceId
          effectiveWorkspaceId = undefined
          try {
            sessionId = await gateway.createSession({ cwd: workspacePath })
          } catch (lastError) {
            return refused('session-create-failed', messageOf(lastError), { workspacePath, workspaceId: lost, ...(cardId === undefined ? {} : { cardId }) })
          }
        }
      }
      await gateway.renameSession(sessionId, sessionTitle(product, goal)).catch(() => undefined)

      const record: SubtaskRecord = {
        product,
        goal,
        workspacePath,
        workspaceId: effectiveWorkspaceId ?? '',
        branch,
        sessionId,
        state: 'running',
        createdAt: now,
        lastActivityAt: now,
        baseline,
        result: {},
        prompt,
        taskKey,
        mode: 'session',
        ...(parentCardId === undefined ? {} : { parentCardId }),
        ...(cardId === undefined ? {} : { cardId }),
        ...(boundary.length === 0 ? {} : { boundary }),
        ...(presetUsed ? { agentPreset: presetId } : {}),
        ...(warnings.length === 0 ? {} : { warnings }),
      }
      await updateLedger(deps.ledgerPath(), ledger => {
        ledger.subtasks[subtaskId] = record
        const existing = ledger.tasks?.[taskKey]
        ledger.tasks = ledger.tasks ?? {}
        ledger.tasks[taskKey] = {
          taskKey,
          title: existing?.title ?? (taskTitle !== '' ? taskTitle : '[boss] ' + product + ': ' + goalHead(goal, 40) + '（整体任务）'),
          goal: existing?.goal ?? goal,
          product: existing?.product ?? product,
          ...(parentCardId === undefined
            ? (existing?.parentCardId === undefined ? {} : { parentCardId: existing.parentCardId })
            : { parentCardId }),
          createdAt: existing?.createdAt ?? now,
          updatedAt: now,
          subtaskIds: [...(existing?.subtaskIds ?? []), subtaskId],
        }
      })

      try {
        if (route !== undefined) {
          await gateway.selectModel(sessionId, route).catch((error: unknown) => {
            console.warn('[dsh-boss-agent] session/selectModel failed for ' + sessionId + '; the session keeps its default route:', error)
          })
        }
        await gateway.prompt(sessionId, prompt)
      } catch (error) {
        const reason = messageOf(error)
        await updateLedger(deps.ledgerPath(), ledger => {
          const existing = ledger.subtasks[subtaskId]
          if (existing !== undefined) {
            existing.state = 'failed'
            existing.result = { reason }
          }
        })
        const settled = await settleCard(deps, exec, subtaskId, record, 'failed', 'the task book could not be queued: ' + reason)
        if (settled.warning !== undefined) warnings.push(settled.warning)
        return refused('prompt-failed', reason, { subtaskId, sessionId, workspacePath, workspaceId: effectiveWorkspaceId ?? '', warning: warnings.join(' | ') })
      }

      void appendAudit(deps.auditDir(), 'dispatch', {
        subtaskId,
        taskKey,
        product,
        workspacePath,
        sessionId,
        ...(cardId === undefined ? {} : { cardId }),
        actor: 'boss-agent',
        mode: 'session',
        detail: { agentPreset: presetUsed ? presetId : undefined, branch, warnings },
      })
      return json({
        ok: true,
        mode: 'session',
        subtaskId,
        sessionId,
        workspaceId: effectiveWorkspaceId ?? '',
        workspacePath,
        branch,
        baseline: { dirtyFiles: baseline.dirtyFiles, digest: baseline.digest, sample: baseline.sample },
        taskKey,
        ...(parentCardId === undefined ? {} : { parentCardId }),
        ...(parentCardId === undefined ? {} : { parentCardReused: !parentCreated }),
        ...(cardId === undefined ? {} : { cardId }),
        ...(presetUsed ? { agentPreset: presetId } : {}),
        ...(route === undefined ? {} : { model: route }),
        ...(warnings.length === 0 ? {} : { warning: warnings.join(' | ') }),
        note: 'The child session runs asynchronously. Read it with boss_status, its structured report with boss_collect, and end it with boss_close.',
      })
    },
  })
}

function buildStatusTool(deps: BossToolDeps): ToolDefinition {
  return defineTool({
    name: 'boss_status',
    description: [
      'Report every dispatched subtask, or one of them, with its state, the tail of its LATEST output (about 2000 characters), and any boundary or branch warning that has appeared since dispatch.',
      'The state is refreshed from the child session on every call: a closed turn moves a running subtask to done, and a running subtask whose newest event is older than stallMinutes moves to stalled.',
      'Read-only apart from that refresh. Use boss_collect for the structured report and boss_close to end a subtask.',
    ].join(' '),
    parameters: {
      subtaskId: { type: 'string', description: 'One subtask id, the ledger key boss_dispatch returned. Omitted: every subtask.' },
    },
    output: {
      schema: { type: 'json' },
      render: renderJson,
    },
    async execute(args, exec) {
      const wanted = typeof args.subtaskId === 'string' ? args.subtaskId.trim() : ''
      const refresh = await refreshLedger(deps, exec)
      const ledger = refresh.ledger
      const ids = wanted === '' ? Object.keys(ledger.subtasks) : [wanted]
      if (wanted !== '' && ledger.subtasks[wanted] === undefined) {
        return refused('subtask-not-found', 'no subtask with id ' + wanted)
      }
      const stallMinutes = readStallMinutes(deps.config())
      const gateway = deps.gateway()
      const rows: Record<string, unknown>[] = []
      // `fromState` is the state the derivation STARTED from: between the read and
      // the write below sit the session reads and two git probes, and a worker that
      // asks a question in that window would otherwise have its waiting_answer
      // clobbered back to running by a stale write (observed on the M2 smoke).
      const refreshed: Array<{ id: string; fromState: SubtaskState; state: SubtaskState; lastActivityAt: number }> = []
      for (const id of ids) {
        const record = ledger.subtasks[id]
        if (record === undefined) continue
        let lastOutput = ''
        let note: string | undefined
        let events: SessionEvent[] = []
        if (record.mode === 'board-fallback') {
          // No session exists in this mode. Reading one would invent an owner.
          const facts = await cardFacts(deps.board(), exec, record)
          if (facts.state !== undefined && facts.state !== record.state) {
            refreshed.push({ id, fromState: record.state, state: facts.state, lastActivityAt: record.lastActivityAt })
          }
          const verification = await verifySubtask(deps, id, record).catch(() => ({ warnings: ['verification-failed'] } as Verification))
          rows.push({
            ...subtaskView(id, record),
            mode: 'board-fallback',
            state: facts.state ?? record.state,
            cardStatus: facts.cardStatus ?? null,
            executions: facts.executions ?? [],
            lastOutput: '',
            note: facts.ok ? 'board-driven card: the board executes it with its own session, so there is no output here' : (facts.note ?? 'card unreadable'),
            ...(verification.boundary === undefined ? {} : { boundary: verification.boundary }),
            ...(verification.branch === undefined ? {} : { branchCheck: verification.branch }),
            ...(verification.warnings.length === 0 ? {} : { warnings: verification.warnings }),
          })
          continue
        }
        try {
          events = await gateway.recentEvents(record.sessionId)
          const text = await gateway.lastAssistantText(record.sessionId).catch(() => '')
          lastOutput = text.length <= OUTPUT_TAIL_CHARS ? text : text.slice(-OUTPUT_TAIL_CHARS)
        } catch (error) {
          note = 'session read failed: ' + messageOf(error)
        }
        // A yielded or waiting subtask is not the boss agent's to refresh: the
        // first belongs to somebody else now, the second waits for an answer.
        const owned = record.yielded === undefined && record.state !== 'waiting_answer' && record.closed === undefined
        const derived = owned ? deriveState(record, events, stallMinutes, Date.now()) : { state: record.state, lastActivityAt: record.lastActivityAt }
        if (derived.state !== record.state || derived.lastActivityAt !== record.lastActivityAt) {
          refreshed.push({ id, fromState: record.state, state: derived.state, lastActivityAt: derived.lastActivityAt })
        }
        const questions = openQuestions(record).map(question => questionView(id, record, question, Date.now()))
        // The guardrails are re-read here on purpose: a child that wandered out
        // of bounds while still working is worth seeing before collect.
        const verification = await verifySubtask(deps, id, record).catch((error: unknown) => ({
          warnings: ['verification-failed: ' + messageOf(error)],
        } as Verification))
        rows.push({
          ...subtaskView(id, record),
          state: derived.state,
          lastActivityAt: derived.lastActivityAt,
          lastOutput,
          ...(questions.length === 0 ? {} : { questions }),
          ...(questions.length === 0 ? {} : { waitingOnAnswer: true }),
          ...(verification.boundary === undefined ? {} : { boundary: verification.boundary }),
          ...(verification.branch === undefined ? {} : { branchCheck: verification.branch }),
          ...(verification.warnings.length === 0 ? {} : { warnings: verification.warnings }),
          ...(note === undefined ? {} : { note }),
        })
      }
      if (refreshed.length > 0) {
        await updateLedger(deps.ledgerPath(), current => {
          for (const entry of refreshed) {
            const target = current.subtasks[entry.id]
            // Somebody moved the record while we were probing: their write wins.
            if (target === undefined || target.state !== entry.fromState) continue
            target.state = entry.state
            target.lastActivityAt = entry.lastActivityAt
          }
        })
      }
      return json({
        ok: true,
        health: await healthSummary(deps, refresh.ledger),
        count: rows.length,
        subtasks: rows,
        ...(refresh.flipped.length === 0 ? {} : { waitingExpired: refresh.flipped }),
        ...(refresh.yielded.length === 0 ? {} : { yielded: refresh.yielded }),
        ...(refresh.notes.length === 0 ? {} : { notes: refresh.notes }),
      })
    },
  })
}

function buildCollectTool(deps: BossToolDeps): ToolDefinition {
  return defineTool({
    name: 'boss_collect',
    description: [
      'Collect the structured report of one subtask: the LAST reply of its child session is scanned for a fenced JSON code block, which becomes the report.',
      'Also diffs the workspace against its dispatch-time baseline and reports boundary violations (new changes outside the declared boundary) and a branch mismatch, both as explicit warnings and never as a silent success.',
      'A workspace that was already dirty at dispatch time is never a failure; only the increment is judged.',
      'Settles the subtask card on the task board through record-external-outcome exactly once (succeeded when a report parsed, failed otherwise).',
      'Returns { state:"failed", reason:"no structured report" } when that last reply carries no parseable JSON block. Read its raw words with boss_status instead.',
    ].join(' '),
    parameters: {
      subtaskId: { type: 'string', required: true, description: 'The subtask to collect, as returned by boss_dispatch.' },
    },
    output: {
      schema: { type: 'json' },
      render: renderJson,
    },
    async execute(args, exec) {
      const subtaskId = String(args.subtaskId ?? '').trim()
      if (subtaskId === '') return refused('invalid-argument', 'subtaskId must not be empty')
      const refresh = await refreshLedger(deps, exec)
      const record = refresh.ledger.subtasks[subtaskId]
      if (record === undefined) return refused('subtask-not-found', 'no subtask with id ' + subtaskId)
      if (record.yielded !== undefined) {
        // Somebody else drives this card now. Reporting its git state as if we
        // owned the subtask would be a lie about who is working there.
        return json({
          state: 'yielded',
          subtaskId,
          sessionId: record.sessionId,
          yielded: record.yielded,
          note: 'another party executed this subtask card, so the boss agent stands down and does not settle it',
        })
      }
      if (record.state === 'failed' && typeof record.result?.reason === 'string') {
        // The judgement already decided why this one died (session-lost,
        // ended-without-report, ...). Re-deriving a reason here would overwrite
        // the only explanation the user has.
        return json({
          state: 'failed',
          subtaskId,
          sessionId: record.sessionId,
          reason: record.result.reason,
          decidedBy: 'liveness',
          report: record.result,
          note: 'the boss watchdog decided this subtask before it was collected; the reason above is that decision',
        })
      }
      if (record.mode === 'board-fallback') {
        // The board ran the card; it also owns the settlement. Read, never settle.
        const facts = await cardFacts(deps.board(), exec, record)
        const verification = await verifySubtask(deps, subtaskId, record)
        void appendAudit(deps.auditDir(), 'collect', {
          subtaskId,
          ...(record.taskKey === undefined ? {} : { taskKey: record.taskKey }),
          product: record.product,
          workspacePath: record.workspacePath,
          ...(record.cardId === undefined ? {} : { cardId: record.cardId }),
          actor: 'boss-agent',
          mode: 'board-fallback',
          detail: { cardStatus: facts.cardStatus ?? null },
        })
        return json({
          state: facts.state === 'done' ? 'done' : facts.state === 'failed' ? 'failed' : 'running',
          mode: 'board-fallback',
          subtaskId,
          cardStatus: facts.cardStatus ?? null,
          executions: facts.executions ?? [],
          note: 'board-driven card: there is no boss-driven session and no structured report here; the board holds the run record',
          ...(facts.note === undefined ? {} : { cardNote: facts.note }),
          ...(verification.boundary === undefined ? {} : { boundary: verification.boundary }),
          ...(verification.branch === undefined ? {} : { branchCheck: verification.branch }),
          ...(verification.warnings.length === 0 ? {} : { warnings: verification.warnings }),
        })
      }
      let text = ''
      try {
        text = await deps.gateway().lastAssistantText(record.sessionId)
      } catch (error) {
        // A worker that already called boss_report does not need its transcript
        // read; only a missing report does.
        const stored = Object.keys(record.result ?? {}).length > 0
        if (!stored) return refused('session-read-failed', messageOf(error), { subtaskId, sessionId: record.sessionId })
      }
      const verification = await verifySubtask(deps, subtaskId, record)
      // boss_report writes the report into the ledger as it happens; the fenced
      // JSON block in the last reply stays as the fallback for a worker that
      // never called it (and for every M0/M1 subtask).
      const stored = Object.keys(record.result ?? {}).length > 0 ? record.result : undefined
      const report = stored ?? parseReport(text)
      if (report === undefined) {
        const settled = await settleCard(deps, exec, subtaskId, record, 'failed', 'collected without a structured report (the worker never called boss_report and its last reply carries no JSON block)')
        await updateLedger(deps.ledgerPath(), current => {
          const target = current.subtasks[subtaskId]
          if (target !== undefined) target.state = 'failed'
        })
        return json({
          state: 'failed',
          reason: 'no structured report',
          subtaskId,
          sessionId: record.sessionId,
          ...(verification.boundary === undefined ? {} : { boundary: verification.boundary }),
          ...(verification.branch === undefined ? {} : { branchCheck: verification.branch }),
          warnings: [
            ...verification.warnings,
            ...(settled.warning === undefined ? [] : [settled.warning]),
            ...(text.trim() === '' ? ['no-output: the child session has produced no assistant message yet'] : []),
          ],
        })
      }
      const settled = await settleCard(deps, exec, subtaskId, record, 'succeeded', String(report.summary ?? '').slice(0, 400))
      await updateLedger(deps.ledgerPath(), current => {
        const target = current.subtasks[subtaskId]
        if (target === undefined) return
        target.result = report
        target.state = 'done'
        target.lastActivityAt = Date.now()
        if (settled.settled) target.settled = { at: Date.now(), outcome: 'succeeded', ...(record.cardId === undefined ? {} : { cardId: record.cardId }) }
      })
      return json({
        state: 'done',
        subtaskId,
        sessionId: record.sessionId,
        report,
        // A result already in the ledger came from boss_report or from an earlier
        // collect; the record says which, and a pre-M2 record says neither.
        reportSource: stored === undefined ? 'reply-json-block' : (record.reportChannel ?? 'ledger'),
        ...(verification.boundary === undefined ? {} : { boundary: verification.boundary }),
        ...(verification.branch === undefined ? {} : { branchCheck: verification.branch }),
        ...(verification.warnings.length === 0 ? {} : { warnings: verification.warnings }),
        ...(settled.warning === undefined ? {} : { boardWarning: settled.warning }),
      })
    },
  })
}

function buildCloseTool(deps: BossToolDeps): ToolDefinition {
  return defineTool({
    name: 'boss_close',
    description: [
      'End and reclaim one subtask: cancel its session ACTIVE turn (session/cancel), optionally archive the session (workspace/archiveSession with stopActivity), settle its card through record-external-outcome, and mark the ledger terminal so nothing polls it again.',
      'Returns exactly what happened: did.turnCancelled is true only when the session controller accepted the cancellation, and the archive result is reported separately. This tool never claims a session was killed.',
      'archive=true hides the session from the workspace surfaces and requests a stop of its turn, descendants, jobs and schedules; archive=false leaves it listed and only stops the turn.',
    ].join(' '),
    parameters: {
      subtaskId: { type: 'string', required: true, description: 'The subtask to close, as returned by boss_dispatch.' },
      archive: { type: 'boolean', description: 'Also archive the child session (default false).' },
    },
    output: {
      schema: { type: 'json' },
      render: renderJson,
    },
    async execute(args, exec) {
      const subtaskId = String(args.subtaskId ?? '').trim()
      if (subtaskId === '') return refused('invalid-argument', 'subtaskId must not be empty')
      const archiveWanted = args.archive === true
      const ledger = await readLedgerSerialized(deps.ledgerPath())
      const record = ledger.subtasks[subtaskId]
      if (record === undefined) return refused('subtask-not-found', 'no subtask with id ' + subtaskId)
      const warnings: string[] = []
      if (record.mode === 'board-fallback') {
        // Nothing of ours to cancel: the board opened the session and owns the
        // card. Closing here means "stop polling this subtask", said out loud.
        const facts = await cardFacts(deps.board(), exec, record)
        const closed: CloseRecord = {
          at: Date.now(),
          cancelled: false,
          archived: false,
          reason: 'board-fallback: dsh-boss-agent owns no session for this card, so nothing was cancelled and nothing was archived',
        }
        if (archiveWanted) warnings.push('archive-skipped: the fallback channel has no session of ours to archive; the board owns it')
        await updateLedger(deps.ledgerPath(), current => {
          const target = current.subtasks[subtaskId]
          if (target === undefined) return
          target.closed = closed
          target.lastActivityAt = closed.at
          if (facts.state !== undefined) target.state = facts.state
        })
        void appendAudit(deps.auditDir(), 'close', {
          subtaskId,
          ...(record.taskKey === undefined ? {} : { taskKey: record.taskKey }),
          product: record.product,
          workspacePath: record.workspacePath,
          ...(record.cardId === undefined ? {} : { cardId: record.cardId }),
          actor: 'boss-agent',
          mode: 'board-fallback',
          detail: { cardStatus: facts.cardStatus ?? null, warnings },
        })
        return json({
          ok: true,
          mode: 'board-fallback',
          subtaskId,
          sessionId: '',
          state: facts.state ?? record.state,
          cardStatus: facts.cardStatus ?? null,
          did: { turnCancelled: false, sessionArchived: false, cardSettled: false, stoppedPolling: true },
          ...(record.cardId === undefined ? {} : { cardId: record.cardId }),
          ...(warnings.length === 0 ? {} : { warnings }),
          note: 'board-driven card: this plugin only stopped tracking it; the board still owns the run and its terminal state.',
        })
      }
      const gateway = deps.gateway()

      let cancelled = false
      try {
        cancelled = await gateway.cancelTurn(record.sessionId)
        if (!cancelled) warnings.push('cancel-refused: the session controller did not accept the cancellation of ' + record.sessionId)
      } catch (error) {
        warnings.push('cancel-failed: session/cancel threw for ' + record.sessionId + ': ' + messageOf(error))
      }

      let archived = false
      if (archiveWanted) {
        try {
          const archivedIds = await gateway.archiveSession(record.sessionId, true)
          archived = archivedIds.includes(record.sessionId)
          if (!archived) warnings.push('archive-not-confirmed: workspace/archiveSession returned ' + JSON.stringify(archivedIds) + ', which does not list ' + record.sessionId)
        } catch (error) {
          warnings.push('archive-failed: workspace/archiveSession threw for ' + record.sessionId + ': ' + messageOf(error) + ' (the turn cancellation above still stands)')
        }
      }

      const refresh = await refreshLedger(deps, exec)
      const current = refresh.ledger.subtasks[subtaskId] ?? record
      const hasReport = current.result !== undefined && Object.keys(current.result).length > 0
      const outcome: 'succeeded' | 'failed' = hasReport ? 'succeeded' : 'failed'
      // A yielded card belongs to whoever took it over: closing our session is
      // cleanup, settling their card would rewrite their result.
      const settled = current.yielded === undefined
        ? await settleCard(deps, exec, subtaskId, current, outcome, hasReport ? 'closed by boss-agent after a structured report' : 'closed by boss-agent without a structured report')
        : { settled: false, warning: 'yield-skipped-settle: card ' + (current.cardId ?? '') + ' was taken over by ' + current.yielded.by + ', so it was NOT settled; only this plugin\'s own session was stopped' }
      if (settled.warning !== undefined) warnings.push(settled.warning)

      const closed: CloseRecord = {
        at: Date.now(),
        cancelled,
        archived,
        ...(warnings.length === 0 ? {} : { reason: warnings.join(' | ') }),
      }
      await updateLedger(deps.ledgerPath(), current => {
        const target = current.subtasks[subtaskId]
        if (target === undefined) return
        target.closed = closed
        // A yielded subtask stays yielded: it is not this plugin's outcome to record.
        target.state = target.yielded === undefined ? (hasReport ? 'done' : 'failed') : 'yielded'
        target.lastActivityAt = closed.at
        if (settled.settled) target.settled = { at: closed.at, outcome, ...(record.cardId === undefined ? {} : { cardId: record.cardId }) }
      })

      void appendAudit(deps.auditDir(), 'close', {
        subtaskId,
        ...(record.taskKey === undefined ? {} : { taskKey: record.taskKey }),
        product: record.product,
        workspacePath: record.workspacePath,
        sessionId: record.sessionId,
        ...(record.cardId === undefined ? {} : { cardId: record.cardId }),
        actor: 'boss-agent',
        mode: record.mode ?? 'session',
        detail: { cancelled, archived, cardSettled: settled.settled, warnings },
      })
      return json({
        ok: true,
        subtaskId,
        sessionId: record.sessionId,
        state: hasReport ? 'done' : 'failed',
        did: {
          turnCancelled: cancelled,
          sessionArchived: archived,
          cardSettled: settled.settled,
          stoppedPolling: true,
        },
        ...(record.cardId === undefined ? {} : { cardId: record.cardId }),
        ...(warnings.length === 0 ? {} : { warnings }),
        note: cancelled
          ? 'The active turn was cancelled. The session itself still exists' + (archived ? ' but is archived (hidden from the workspace surfaces).' : ' and is still listed.')
          : 'The turn was NOT confirmed cancelled, so treat the child as possibly still running.',
      })
    },
  })
}

/** The sentence every caller gets, so the rule is never paraphrased differently. */
const VERDICT_RULE = "收尾判定规则：readyToClose 为 true 当且仅当该任务下没有任何子任务处于 running / queued / waiting_answer / stalled 之一。   · done、failed、blocked、yielded 都算\"已结束\"，不阻止收尾：failed/blocked 是要汇报的结论（必须连同原因列出），yielded 表示已被第三方接管、不再由 boss 驱动。   · waiting_answer 阻止收尾：还有问题没答完，先 boss_answer。   · stalled 阻止收尾：通常是等待超时或长时间无活动，先 boss_answer 或 boss_close 处理。   · running / queued 阻止收尾：还在动。   一句话判词：可以收尾 = 全部子任务都已结束（含失败与让位）；还不能收尾 = 还有 N 项在进行 / 待答 / 停滞。"

function buildAnswerTool(deps: BossToolDeps): ToolDefinition {
  return defineTool({
    name: 'boss_answer',
    description: [
      'Answer one question a worker raised through boss_ask_parent, and put that subtask back to running.',
      'The answer is delivered into the SAME child session as a user message, so the worker continues from where it stopped instead of restarting.',
      'Omit questionId to answer the oldest open question of that subtask. Read the open ones with boss_inbox first.',
      'Refuses with no-open-question when there is nothing to answer, and never answers a subtask another party took over.',
    ].join(' '),
    parameters: {
      subtaskId: { type: 'string', required: true, description: 'The waiting subtask.' },
      answer: { type: 'string', required: true, description: 'The decision, in words the worker can act on.' },
      questionId: { type: 'string', description: 'One specific open question. Omitted: the oldest open one.' },
    },
    output: { schema: { type: 'json' }, render: renderJson },
    async execute(args, exec) {
      const subtaskId = String(args.subtaskId ?? '').trim()
      const answer = String(args.answer ?? '').trim()
      const questionId = typeof args.questionId === 'string' ? args.questionId.trim() : ''
      if (subtaskId === '') return refused('invalid-argument', 'subtaskId must not be empty')
      if (answer === '') return refused('invalid-argument', 'answer must not be empty')
      const refresh = await refreshLedger(deps, exec)
      const record = refresh.ledger.subtasks[subtaskId]
      if (record === undefined) return refused('subtask-not-found', 'no subtask with id ' + subtaskId)
      if (record.yielded !== undefined) {
        return refused('yielded', 'subtask ' + subtaskId + ' was taken over by ' + record.yielded.by + '; the boss agent does not answer for it', { yielded: record.yielded })
      }
      const open = openQuestions(record)
      const target = questionId === '' ? open[0] : open.find(question => question.id === questionId)
      if (target === undefined) {
        return refused('no-open-question', questionId === ''
          ? 'subtask ' + subtaskId + ' has no open question'
          : 'no open question ' + questionId + ' on subtask ' + subtaskId, {
          openQuestions: open.map(question => ({ questionId: question.id, question: question.text })),
        })
      }
      const message = [
        '【boss 答复】问题 ' + target.id,
        '问题：' + target.text,
        '',
        '答复：' + answer,
        '',
        '（来自 dsh-boss-agent：继续你的任务；完成后用 boss_report 交回结论。）',
      ].join('\n')
      try {
        await deps.gateway().prompt(record.sessionId, message)
      } catch (error) {
        return refused('deliver-failed', messageOf(error), { subtaskId, questionId: target.id, sessionId: record.sessionId })
      }
      const now = Date.now()
      await updateLedger(deps.ledgerPath(), current => {
        const record2 = current.subtasks[subtaskId]
        if (record2 === undefined) return
        const question = (record2.questions ?? []).find(item => item.id === target.id)
        if (question !== undefined) {
          question.state = 'answered'
          question.answeredAt = now
          question.answer = answer
        }
        record2.state = 'running'
        record2.lastActivityAt = now
        // Stamp the delivery: until the child starts a NEWER turn, its previous
        // turn ending must not be read as "died without reporting".
        record2.lastNudgeAt = now
      })
      void appendAudit(deps.auditDir(), 'answer', {
        subtaskId,
        ...(record.taskKey === undefined ? {} : { taskKey: record.taskKey }),
        product: record.product,
        workspacePath: record.workspacePath,
        sessionId: record.sessionId,
        ...(record.cardId === undefined ? {} : { cardId: record.cardId }),
        actor: 'boss-agent',
        detail: { questionId: target.id, question: target.text, answer },
      })
      return json({
        ok: true,
        subtaskId,
        questionId: target.id,
        delivered: true,
        sessionId: record.sessionId,
        state: 'running',
        note: 'The answer is a user message in the child session; the worker continues from there.',
      })
    },
  })
}

function buildInboxTool(deps: BossToolDeps): ToolDefinition {
  return defineTool({
    name: 'boss_inbox',
    description: [
      'List every question workers are still waiting on, grouped by boss task, so the boss can batch them into ONE question to the human.',
      'Each row: questionId, subtaskId, product, workspace, the question, its options, how long it has waited, and the subtask state.',
      'Only subtasks that are waiting on an answer appear here (waiting_answer or stalled); a subtask that already reported is not waiting.',
      'Read-only apart from the waiting-window refresh (a subtask past waitingMinutes turns stalled and keeps its question).',
    ].join(' '),
    parameters: {
      taskKey: { type: 'string', description: 'Only questions of this boss task. Omitted: every task.' },
    },
    output: { schema: { type: 'json' }, render: renderJson },
    async execute(args, exec) {
      const wanted = typeof args.taskKey === 'string' ? args.taskKey.trim() : ''
      const refresh = await refreshLedger(deps, exec)
      const now = Date.now()
      const groups = new Map<string, { taskKey: string; parentCardId?: string; questions: Record<string, unknown>[] }>()
      // A question can OUTLIVE its subtask: a worker asks, then reports without
      // waiting for the answer, and the record is terminal while the question is
      // still open. Those never block scheduling, but dropping them silently is
      // how a real question dies — so they are listed separately.
      const settledOpen: Record<string, unknown>[] = []
      let total = 0
      for (const [subtaskId, record] of Object.entries(refresh.ledger.subtasks ?? {})) {
        if (record === undefined) continue
        const open = openQuestions(record)
        if (open.length === 0) continue
        const key = record.taskKey ?? ''
        if (wanted !== '' && key !== wanted) continue
        const waiting = record.state === 'waiting_answer' || record.state === 'stalled'
        if (!waiting) {
          for (const question of open) {
            settledOpen.push({
              ...(questionView(subtaskId, record, question, now) as unknown as Record<string, unknown>),
              subtaskState: record.state,
              blocksScheduling: false,
            })
          }
          continue
        }
        const task = key === '' ? undefined : refresh.ledger.tasks?.[key]
        const group = groups.get(key) ?? {
          taskKey: key === '' ? '(no taskKey)' : key,
          ...(task?.parentCardId === undefined ? {} : { parentCardId: task.parentCardId }),
          questions: [],
        }
        for (const question of open) {
          group.questions.push(questionView(subtaskId, record, question, now) as unknown as Record<string, unknown>)
          total += 1
        }
        groups.set(key, group)
      }
      const settledOpenCount = settledOpen.length
      return json({
        ok: true,
        count: total,
        waitingSubtasks: total,
        groups: [...groups.values()],
        settledOpen,
        settledOpenCount,
        ...(refresh.flipped.length === 0 ? {} : { waitingExpired: refresh.flipped }),
        note: [
          total === 0 ? 'no subtask is waiting on an answer' : 'batch these into one message to the human, then answer each with boss_answer',
          settledOpenCount === 0
            ? ''
            : '; ' + settledOpenCount + ' more question(s) belong to subtasks that already reported (settledOpen): they do NOT block scheduling, but the worker asked and never got an answer — decide whether to answer them (boss_answer still works) or record why not',
        ].filter(part => part !== '').join(''),
      })
    },
  })
}

function buildSummaryTool(deps: BossToolDeps): ToolDefinition {
  return defineTool({
    name: 'boss_summary',
    description: [
      'Whole-task wrap-up view: the parent card, every subtask with its state, report summary, boundary violations, branch check and pending questions, the counts per state, and a readyToClose verdict.',
      'Verdict rule: readyToClose is true only when NO subtask is running / queued / waiting_answer / stalled. done, failed, blocked and yielded all count as settled and never block closing; failed and blocked are reported as failures with their reason, yielded is flagged as taken over by another party.',
      'Failures are listed separately, so one failed product never hides behind another product\'s success.',
      'Read-only apart from the waiting-window refresh and takeover detection.',
    ].join(' '),
    parameters: {
      taskKey: { type: 'string', required: true, description: 'The boss task to summarise (the taskKey boss_dispatch returned).' },
    },
    output: { schema: { type: 'json' }, render: renderJson },
    async execute(args, exec) {
      const taskKey = String(args.taskKey ?? '').trim()
      if (taskKey === '') return refused('invalid-argument', 'taskKey must not be empty')
      const refresh = await refreshLedger(deps, exec)
      const ledger = refresh.ledger
      const task: BossTaskRecord | undefined = ledger.tasks?.[taskKey]
      const ids = task?.subtaskIds?.filter(id => ledger.subtasks[id] !== undefined)
        ?? Object.entries(ledger.subtasks ?? {}).filter(([, record]) => record?.taskKey === taskKey).map(([id]) => id)
      if (ids.length === 0) {
        return refused('task-not-found', 'no subtask belongs to boss task ' + taskKey, { taskKey })
      }
      const counts = { done: 0, failed: 0, blocked: 0, stalled: 0, waiting_answer: 0, running: 0, queued: 0, yielded: 0 }
      const rows: Record<string, unknown>[] = []
      const failures: Record<string, unknown>[] = []
      const pending: Record<string, unknown>[] = []
      const yielded: Record<string, unknown>[] = []
      for (const id of ids) {
        const record = ledger.subtasks[id]
        if (record === undefined) continue
        counts[record.state] = (counts[record.state] ?? 0) + 1
        const verification = record.yielded === undefined
          ? await verifySubtask(deps, id, record).catch(() => ({ warnings: ['verification-failed'] } as Verification))
          : ({ warnings: [] } as Verification)
        const questions = openQuestions(record).map(question => questionView(id, record, question, Date.now()))
        const report = record.result ?? {}
        const row = {
          subtaskId: id,
          product: record.product,
          workspacePath: record.workspacePath,
          workspaceId: record.workspaceId,
          state: record.state,
          title: record.goal.length > 80 ? record.goal.slice(0, 77) + '...' : record.goal,
          reportSummary: typeof report.summary === 'string' ? report.summary : '',
          reportOpen: Array.isArray(report.open) ? report.open : [],
          boundary: verification.boundary === undefined ? null : {
            checked: verification.boundary.checked,
            violations: verification.boundary.violations,
          },
          branchCheck: verification.branch === undefined ? null : verification.branch,
          questions,
          lastActivityAt: record.lastActivityAt,
          ...(record.yielded === undefined ? {} : { yielded: record.yielded }),
          ...(record.closed === undefined ? {} : { closed: record.closed }),
          ...(verification.warnings.length === 0 ? {} : { warnings: verification.warnings }),
        }
        rows.push(row as unknown as Record<string, unknown>)
        if (record.state === 'failed' || record.state === 'blocked') {
          const reason = typeof report.reason === 'string'
            ? report.reason
            : record.state === 'blocked'
              ? 'dispatch was refused (no workspace was usable)'
              : 'the subtask did not produce a structured report'
          failures.push({ subtaskId: id, product: record.product, state: record.state, reason, title: row.title })
        }
        if (record.state === 'waiting_answer' || record.state === 'stalled') {
          pending.push({ subtaskId: id, product: record.product, state: record.state, questions: questions.length })
        }
        if (record.state === 'yielded') {
          yielded.push({ subtaskId: id, product: record.product, by: record.yielded?.by ?? 'third-party' })
        }
      }
      const blocking = counts.running + counts.queued + counts.waiting_answer + counts.stalled
      const readyToClose = blocking === 0
      return json({
        ok: true,
        taskKey,
        ...(task?.parentCardId === undefined ? {} : { parentCardId: task.parentCardId }),
        ...(task?.title === undefined ? {} : { taskTitle: task.title }),
        counts,
        subtasks: rows,
        failures,
        pending,
        yielded,
        readyToClose,
        health: await healthSummary(deps, ledger),
        verdict: readyToClose ? '可以收尾：全部子任务都已结束（失败项与让位项列在上面）' : '还不能收尾：还有 ' + blocking + ' 项在进行 / 待答 / 停滞',
        verdictRule: VERDICT_RULE,
        ...(refresh.flipped.length === 0 ? {} : { waitingExpired: refresh.flipped }),
        ...(refresh.yielded.length === 0 ? {} : { newlyYielded: refresh.yielded }),
      })
    },
  })
}

function buildFinishTool(deps: BossToolDeps): ToolDefinition {
  return defineTool({
    name: 'boss_finish',
    description: [
      'Close out a whole boss task: settles the PARENT card through the board external-outcome channel, using the same readyToClose rule boss_summary reports.',
      'Refuses with not-ready (and lists the blocking subtasks) while anything is running / queued / waiting_answer / stalled — it will not close a task that is still moving.',
      'The parent settles succeeded only when no subtask is failed or blocked; otherwise it settles failed and the failure digest goes into the recorded summary.',
      'Returns { ok, taskKey, outcome, counts, did:{ parentCardSettled, cardId }, failures[] }. Subtask cards are settled by boss_collect / boss_report, not here.',
    ].join(' '),
    parameters: {
      taskKey: { type: 'string', required: true, description: 'The boss task to close (the taskKey boss_dispatch returned).' },
      summary: { type: 'string', description: 'What to record on the parent card. Omitted: a composed digest of counts and failures.' },
    },
    output: { schema: { type: 'json' }, render: renderJson },
    async execute(args, exec) {
      const taskKey = String(args.taskKey ?? '').trim()
      if (taskKey === '') return refused('invalid-argument', 'taskKey must not be empty')
      const refresh = await refreshLedger(deps, exec)
      const ledger = refresh.ledger
      const task: BossTaskRecord | undefined = ledger.tasks?.[taskKey]
      const ids = task?.subtaskIds?.filter(id => ledger.subtasks[id] !== undefined)
        ?? Object.entries(ledger.subtasks ?? {}).filter(([, record]) => record?.taskKey === taskKey).map(([id]) => id)
      if (ids.length === 0) return refused('task-not-found', 'no subtask belongs to boss task ' + taskKey, { taskKey })

      const counts: Record<string, number> = { done: 0, failed: 0, blocked: 0, stalled: 0, waiting_answer: 0, running: 0, queued: 0, yielded: 0 }
      const blocking: Array<{ subtaskId: string; product: string; state: string }> = []
      const failures: Array<{ subtaskId: string; product: string; state: string; reason: string }> = []
      const BLOCKING = ['running', 'queued', 'waiting_answer', 'stalled']
      for (const id of ids) {
        const record = ledger.subtasks[id]
        if (record === undefined) continue
        counts[record.state] = (counts[record.state] ?? 0) + 1
        if (BLOCKING.includes(record.state)) blocking.push({ subtaskId: id, product: record.product, state: record.state })
        if (record.state === 'failed' || record.state === 'blocked') {
          const report = record.result ?? {}
          failures.push({
            subtaskId: id,
            product: record.product,
            state: record.state,
            reason: typeof report.reason === 'string' ? report.reason : 'no structured report',
          })
        }
      }
      if (blocking.length > 0) {
        return refused('not-ready', 'this task still has ' + blocking.length + ' subtask(s) in progress or waiting: ' + blocking.map(item => item.product + '=' + item.state).join(', '), {
          taskKey,
          counts,
          blocking,
          hint: 'answer or close each of them first (boss_answer / boss_close), then call boss_finish again',
        })
      }

      const outcome: 'succeeded' | 'failed' = failures.length === 0 ? 'succeeded' : 'failed'
      const composed = 'boss task ' + taskKey + ': ' + ids.length + ' 个子任务，done ' + counts.done + ' / failed ' + counts.failed + ' / blocked ' + counts.blocked + ' / yielded ' + counts.yielded
        + (failures.length === 0 ? '' : '；失败项：' + failures.map(item => item.product + '(' + item.reason + ')').join('; '))
      const summaryText = (typeof args.summary === 'string' ? args.summary.trim() : '') !== ''
        ? String(args.summary).trim()
        : composed

      let parentCardSettled = false
      let boardWarning: string | undefined
      const parentCardId = task?.parentCardId
      if (readSwitch(deps.config(), 'boardMirror') && parentCardId !== undefined && parentCardId !== '') {
        const write = await deps.board().recordOutcome(exec, parentCardId, outcome, summaryText.slice(0, 400))
        parentCardSettled = write.ok
        if (!write.ok) boardWarning = write.warning
      } else {
        boardWarning = 'no-parent-card: this task has no parent card (boardMirror off, or the card could not be created), so only the ledger records the finish'
      }

      await updateLedger(deps.ledgerPath(), current => {
        const target = current.tasks?.[taskKey]
        if (target === undefined) return
        target.finished = { at: Date.now(), outcome, ...(parentCardId === undefined ? {} : { cardId: parentCardId }), summary: summaryText }
        target.updatedAt = Date.now()
      })
      const projection = await projectParent(deps, exec, ledger, taskKey).catch(() => undefined)
      if (projection !== undefined) boardWarning = boardWarning ?? projection
      void appendAudit(deps.auditDir(), 'finish', {
        taskKey,
        actor: 'boss-agent',
        ...(parentCardId === undefined ? {} : { cardId: parentCardId }),
        detail: { outcome, counts, failures, parentCardSettled, summary: summaryText },
      })

      return json({
        ok: true,
        taskKey,
        outcome,
        counts,
        did: { parentCardSettled, ...(parentCardId === undefined ? {} : { cardId: parentCardId }) },
        failures,
        yielded: ids.filter(id => ledger.subtasks[id]?.state === 'yielded'),
        summary: summaryText,
        ...(boardWarning === undefined ? {} : { boardWarning }),
        ...(counts.done + counts.failed + counts.blocked + counts.yielded === ids.length
          ? {}
          : { note: 'some subtasks were neither done nor failed; the counts above are the whole truth' }),
      })
    },
  })
}

function buildWatchTool(deps: BossToolDeps): ToolDefinition {
  return defineTool({
    name: 'boss_watch',
    description: [
      'Long-poll one task (or one subtask) and return as soon as anything changes: use this INSTEAD of calling boss_status in a loop.',
      'The first call for a filter establishes a baseline and returns immediately; after that it returns the moment a state, question, report or card column changes, or after timeoutMs (default 60000, max 300000) with an explicit timedOut:true.',
      'Each wait iteration runs the same judgement pass the watchdog runs, so a worker whose turn ends without a report is noticed here within one iteration — you do not depend on the worker calling back.',
      'Changes are reported with kind: added | removed | state | question | report | card.',
    ].join(' '),
    parameters: {
      taskKey: { type: 'string', description: 'Watch every subtask of this boss task.' },
      subtaskId: { type: 'string', description: 'Watch exactly this subtask.' },
      timeoutMs: { type: 'integer', description: 'How long to wait when nothing changes (default 60000, capped at 300000).' },
    },
    output: { schema: { type: 'json' }, render: renderJson },
    async execute(args, exec) {
      const taskKey = typeof args.taskKey === 'string' ? args.taskKey.trim() : ''
      const subtaskId = typeof args.subtaskId === 'string' ? args.subtaskId.trim() : ''
      if (taskKey === '' && subtaskId === '') {
        return refused('invalid-argument', 'boss_watch needs taskKey or subtaskId')
      }
      const raw = typeof args.timeoutMs === 'number' ? args.timeoutMs : Number(args.timeoutMs)
      const timeoutMs = Number.isFinite(raw) ? Math.min(Math.max(raw, 1000), 300_000) : 60_000
      const result = await waitForChanges(
        deps,
        exec,
        { ...(taskKey === '' ? {} : { taskKey }), ...(subtaskId === '' ? {} : { subtaskId }) },
        timeoutMs,
      )
      return json({ ok: true, ...result })
    },
  })
}


function buildHealthTool(deps: BossToolDeps): ToolDefinition {
  return defineTool({
    name: 'boss_health',
    description: [
      'Read-only: is the boss watchdog actually running in THIS process, and if not, why not.',
      'Returns pollSeconds, watchdogStarted, cycles, lastPollAt/lastPollAgoMs, lastError (the last cycle failure verbatim),',
      'appliedAt, applyCount, stoppedReason, disposeCount, nonTerminalSubtasks, pid, plus restartSuspected with the',
      'restartReasons that fired (watchdog-not-started / poll-overdue / watchdog-stopped).',
      'It starts the timer if this process has none (pollSeconds > 0), so a hot reload that re-registered the tools',
      'without re-applying the plugin is healed by the first call instead of staying silently unwatched.',
      'Use it when the board and the ledger disagree, or after upgrading a build that carries a timer.',
    ].join(' '),
    parameters: {},
    output: { schema: { type: 'json' }, render: renderJson },
    async execute(_args, exec) {
      const startedBefore = ensureWatchdogFor(deps, exec) !== undefined
      // A broken ledger is precisely when this record matters, so a read failure must
      // not turn the health check itself into an error.
      let ledger: BossLedger | undefined
      let ledgerError: string | undefined
      try {
        ledger = await readLedgerSerialized(deps.ledgerPath())
      } catch (error) {
        ledgerError = messageOf(error)
      }
      const subtasks = Object.values(ledger?.subtasks ?? {}).filter(record => record !== undefined)
      const nonTerminal = subtasks.filter(record => !['done', 'failed', 'blocked', 'yielded'].includes(record.state)).length
      const health = await watchdogHealth(deps, nonTerminal)
      return json({
        ok: true,
        ...health,
        startedByThisCall: health.watchdogStarted && !startedBefore,
        subtasks: subtasks.length,
        ...(ledgerError === undefined ? {} : { ledgerError }),
        ledgerPath: deps.ledgerPath(),
        auditDir: deps.auditDir(),
        note: health.restartSuspected
          ? 'the watchdog does not look healthy: read restartReasons. A build that carries a timer only runs after a dsh web restart; touching a file re-registers the tools but not the timer.'
          : 'the watchdog is running (or deliberately disabled with pollSeconds: 0)',
      })
    },
  })
}
