/**
 * The watchdog: the boss side looks, instead of waiting to be told.
 *
 * The design defect this fixes is real and was reported by a user: a worker that
 * dies (network drop, crashed turn, a session that vanished) never calls back, so
 * a purely read-time model keeps showing `running` until somebody happens to call
 * boss_status — and even then only after stallMinutes. Two facts are therefore
 * established by poll, not by callback:
 *
 *   - the session is GONE                    -> failed / session-lost (immediately)
 *   - the last turn ENDED with no report     -> failed / ended-without-report (immediately)
 *
 * Everything else (waiting window, silence) keeps its existing meaning, and every
 * decision in here goes through {@link judgeLiveness} — the same function
 * boss_status, boss_collect and boss_watch use, so the four can never disagree.
 *
 * A poll also PROJECTS the outcome onto the board (state tag + progress tag) and
 * settles a card that has reached a terminal state, because "the ledger says failed
 * but the card still sits in todo with an empty summary" is precisely what the
 * user could not read.
 *
 * @module dsh-boss-agent/watchdog
 */
import { readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { appendAudit } from './audit.ts'
import type { BoardBridge } from './board.ts'
import type { BossAgentConfig } from './config.ts'
import { readPollSeconds, readStallMinutes, readSwitch, readWaitingMinutes } from './config.ts'
import type { BossGateway, SessionEvent } from './gateway.ts'
import { BOSS_AGENT_INITIATOR } from './takeover.ts'
import { readLedgerSerialized, updateLedger, type BossLedger, type BossTaskRecord, type SubtaskRecord, type SubtaskState } from './ledger.ts'
import { judgeLiveness, type Basis, type Probe } from './liveness.ts'
import { openQuestions } from './questions.ts'

/** What the poll needs from the plugin. */
export interface WatchdogDeps {
  config(): BossAgentConfig | undefined
  gateway(): BossGateway
  ledgerPath(): string
  auditDir(): string
  board(): BoardBridge
}

/** One state change produced by a poll. */
export interface PollChange {
  subtaskId: string
  taskKey?: string
  product: string
  from: SubtaskState
  to: SubtaskState
  basis: Basis
  reason?: string
}

/** One poll's outcome. */
export interface PollReport {
  scanned: number
  skipped: number
  changed: PollChange[]
  /** Ids whose waiting window flipped to stalled in this pass. */
  flipped: string[]
  /** Ids newly marked as taken over by another party. */
  yielded: string[]
  warnings: string[]
  notes: string[]
  ledger: BossLedger
}

/** The thrown value's message. */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Whether a probe failure means "the session no longer exists". */
function isSessionLost(error: unknown): boolean {
  const code = String((error as { code?: unknown } | null)?.code ?? '')
  const text = (code + ' ' + messageOf(error)).toLowerCase()
  return text.includes('session/not-found') || text.includes('not found') || text.includes('no such session')
}

/** Probe one child session without ever throwing. */
export async function probeSession(gateway: BossGateway, sessionId: string): Promise<Probe> {
  if (sessionId === '') return { kind: 'lost', reason: 'the subtask record has no session id' }
  try {
    return { kind: 'ok', events: await gateway.recentEvents(sessionId) }
  } catch (error) {
    return isSessionLost(error)
      ? { kind: 'lost', reason: messageOf(error) }
      : { kind: 'unknown', reason: messageOf(error) }
  }
}

/** Whether the child's last reply carries a parseable report block. */
export function replyHasReport(text: string): boolean {
  const pattern = new RegExp(String.fromCharCode(96, 96, 96) + '(?:json)?\\s*\\n([\\s\\S]*?)' + String.fromCharCode(96, 96, 96), 'gu')
  for (const match of text.matchAll(pattern)) {
    try {
      const parsed = JSON.parse(match[1])
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) return true
    } catch {
      // Not JSON: keep looking.
    }
  }
  return false
}

/** One board-driven record's facts. */
interface CardFacts {
  ok: boolean
  cardStatus?: string
  state?: SubtaskState
  executions?: Array<{ result?: string; initiatedBy?: string; external?: boolean; sessionId?: string }>
  note?: string
}

/**
 * Read a `board-fallback` subtask's card (the board, not this plugin, runs it).
 * @param board - the board bridge.
 * @param exec - the calling tool's run context.
 * @param record - the ledger record.
 * @returns the card facts, or why there are none.
 */
export async function cardFacts(board: BoardBridge, exec: unknown, record: SubtaskRecord): Promise<CardFacts> {
  if (record.cardId === undefined || record.cardId === '') return { ok: false, note: 'board-fallback subtask has no card id, so its state cannot be read' }
  const card = await board.readCard(exec, record.cardId) as
    | { ok?: unknown; task?: { status?: string; executions?: Array<Record<string, unknown>> } }
    | undefined
  if (card === undefined || card.task === undefined) return { ok: false, note: 'the subtask card ' + record.cardId + ' could not be read' }
  const status = typeof card.task.status === 'string' ? card.task.status : ''
  const mapped: SubtaskState = status === 'done' || status === 'verified'
    ? 'done'
    : status === 'failed'
      ? 'failed'
      : status === 'running'
        ? 'running'
        : 'queued'
  return {
    ok: true,
    cardStatus: status,
    state: mapped,
    executions: (card.task.executions ?? []).map(execution => ({
      ...(typeof execution.result === 'string' ? { result: execution.result } : {}),
      ...(typeof execution.initiatedBy === 'string' ? { initiatedBy: execution.initiatedBy } : {}),
      ...(execution.external === true ? { external: true } : {}),
      ...(typeof execution.sessionId === 'string' ? { sessionId: execution.sessionId } : {}),
    })),
  }
}

/**
 * Mark every subtask whose card was taken over by someone else.
 *
 * "Ours" is exact and deliberately narrow: `external === true` AND
 * `initiatedBy === 'boss-agent'`. Anything else on a card this plugin dispatched
 * means another party is driving it, and the plugin stands down rather than
 * writing into a workspace someone else is editing.
 */
async function markTakeovers(
  deps: WatchdogDeps,
  exec: unknown,
  ledger: BossLedger,
): Promise<{ marked: string[]; notes: string[]; audit: Array<Record<string, unknown>> }> {
  const marked: string[] = []
  const notes: string[] = []
  const audit: Array<Record<string, unknown>> = []
  for (const [subtaskId, record] of Object.entries(ledger.subtasks ?? {})) {
    if (record === undefined) continue
    if (record.yielded !== undefined) continue
    if (record.state === 'done' || record.state === 'failed' || record.state === 'blocked') continue
    // A board-fallback subtask is executed BY the board; its executions are the
    // intended owner, not a takeover.
    if (record.mode === 'board-fallback') continue
    if (record.cardId === undefined || record.cardId === '') continue
    const card = await deps.board().readCard(exec, record.cardId) as
      | { ok?: unknown; task?: { executions?: Array<{ id?: string; initiatedBy?: string; external?: boolean }> } }
      | undefined
    if (card === undefined) {
      notes.push(subtaskId + ': board-read-unavailable: could not read card ' + record.cardId + ', so takeover could not be checked')
      continue
    }
    const foreign = (card.task?.executions ?? []).filter(execution => !(execution.external === true && execution.initiatedBy === BOSS_AGENT_INITIATOR))
    if (foreign.length === 0) continue
    const first = foreign[0]
    const by = typeof first.initiatedBy === 'string' && first.initiatedBy !== '' ? first.initiatedBy : 'third-party'
    record.yielded = {
      at: Date.now(),
      by,
      ...(first.id === undefined ? {} : { executionId: first.id }),
      reason: 'another party executed card ' + record.cardId + ' (' + foreign.length + ' foreign execution(s)); the boss agent stands down and stops driving this subtask',
    }
    record.state = 'yielded'
    record.lastActivityAt = record.yielded.at
    marked.push(subtaskId)
    audit.push({
      subtaskId,
      ...(record.taskKey === undefined ? {} : { taskKey: record.taskKey }),
      product: record.product,
      workspacePath: record.workspacePath,
      sessionId: record.sessionId,
      cardId: record.cardId,
      actor: by,
      detail: record.yielded,
    })
    await projectSubtask(deps, exec, record, 'yielded')
  }
  return { marked, notes, audit }
}

/** The boss: tag that mirrors one subtask's state onto its card. */
export function stateTag(state: SubtaskState): string {
  return 'boss:' + state
}

/**
 * Project one subtask's state onto its card's tags.
 * @returns a warning when the projection failed, else undefined.
 */
export async function projectSubtask(deps: WatchdogDeps, exec: unknown, record: { cardId?: string }, state: SubtaskState): Promise<string | undefined> {
  if (!readSwitch(deps.config(), 'boardMirror')) return undefined
  if (record.cardId === undefined || record.cardId === '') return undefined
  const write = await deps.board().updateTags(exec, record.cardId, [stateTag(state)])
  return write.ok ? undefined : write.warning
}

/**
 * Project a task's progress onto its parent card.
 * @returns a warning when the projection failed, else undefined.
 */
export async function projectParent(deps: WatchdogDeps, exec: unknown, ledger: BossLedger, taskKey: string): Promise<string | undefined> {
  if (!readSwitch(deps.config(), 'boardMirror')) return undefined
  const task: BossTaskRecord | undefined = ledger.tasks?.[taskKey]
  const parentCardId = task?.parentCardId
  if (parentCardId === undefined || parentCardId === '') return undefined
  const ids = task?.subtaskIds ?? Object.entries(ledger.subtasks ?? {}).filter(([, record]) => record?.taskKey === taskKey).map(([id]) => id)
  if (ids.length === 0) return undefined
  const settled = ids.filter(id => {
    const state = ledger.subtasks[id]?.state
    return state === 'done' || state === 'failed' || state === 'blocked' || state === 'yielded'
  }).length
  const managed = ['boss:progress=' + settled + '/' + ids.length]
  if (task?.finished !== undefined) managed.push('boss:finished')
  const write = await deps.board().updateTags(exec, parentCardId, managed)
  return write.ok ? undefined : write.warning
}

/**
 * Run one judgement pass over every subtask that can still move.
 *
 * This is the ONLY place that writes a state change, so the watchdog timer, every
 * tool call and boss_watch all produce identical bookkeeping (ledger +
 * board projection + audit + card settlement).
 * @param deps - watchdog dependencies.
 * @param exec - the calling tool's run context.
 * @param options - `now` and `source` (which entry point ran the pass).
 * @returns what the pass scanned and changed.
 */
export async function runPoll(
  deps: WatchdogDeps,
  exec: unknown,
  options: { now?: number; source?: string } = {},
): Promise<PollReport> {
  const now = options.now ?? Date.now()
  const config = deps.config()
  const stallMinutes = readStallMinutes(config)
  const waitingMinutes = readWaitingMinutes(config)
  let ledger = await readLedgerSerialized(deps.ledgerPath())

  const takeover = await markTakeovers(deps, exec, ledger)
  if (takeover.marked.length > 0) {
    await updateLedger(deps.ledgerPath(), current => {
      for (const id of takeover.marked) {
        const target = current.subtasks[id]
        const source = ledger.subtasks[id]
        if (target === undefined || source?.yielded === undefined) continue
        target.yielded = source.yielded
        target.state = 'yielded'
        target.lastActivityAt = source.yielded.at
      }
    })
    for (const entry of takeover.audit) void appendAudit(deps.auditDir(), 'takeover', entry as Record<string, never>)
    ledger = await readLedgerSerialized(deps.ledgerPath())
  }
  for (const note of takeover.notes) void appendAudit(deps.auditDir(), 'error', { actor: 'boss-agent', detail: { note } })

  // Board-driven records take their state from the card, never from a session.
  const boardUpdates: Array<{ id: string; from: SubtaskState; to: SubtaskState }> = []
  for (const [id, record] of Object.entries(ledger.subtasks ?? {})) {
    if (record?.mode !== 'board-fallback') continue
    if (record.yielded !== undefined || record.closed !== undefined) continue
    const facts = await cardFacts(deps.board(), exec, record).catch(() => undefined)
    if (facts?.state === undefined || facts.state === record.state) continue
    boardUpdates.push({ id, from: record.state, to: facts.state })
  }

  // Live sessions: probe, judge, collect.
  const gateway = (() => {
    try {
      return deps.gateway()
    } catch (error) {
      void appendAudit(deps.auditDir(), 'error', { actor: 'boss-agent', detail: { note: 'gateway unavailable during poll: ' + messageOf(error) } })
      return undefined
    }
  })()

  const changes: PollChange[] = []
  const warnings: string[] = []
  const notes: string[] = []
  let scanned = 0
  let skipped = 0
  for (const [subtaskId, record] of Object.entries(ledger.subtasks ?? {})) {
    if (record === undefined) continue
    if (record.mode === 'board-fallback' || record.yielded !== undefined || record.closed !== undefined) {
      skipped += 1
      continue
    }
    if (record.state === 'done' || record.state === 'failed' || record.state === 'blocked') {
      skipped += 1
      continue
    }
    if (gateway === undefined) {
      skipped += 1
      continue
    }
    scanned += 1
    const probe = await probeSession(gateway, record.sessionId)
    // The report check is only worth a session read when the turn may be over.
    let lastReplyHasReport = false
    if (probe.kind === 'ok' && Object.keys(record.result ?? {}).length === 0) {
      const closed = (() => {
        try {
          return probe.events.length > 0
        } catch {
          return false
        }
      })()
      if (closed) {
        const text = await gateway.lastAssistantText(record.sessionId).catch(() => '')
        lastReplyHasReport = replyHasReport(text)
      }
    }
    const verdict = judgeLiveness({ record, probe, lastReplyHasReport, now, stallMinutes, waitingMinutes })
    // The projection is refreshed even when nothing changed: a card whose tag was
    // lost (process restart, a human editing tags) heals on the next cycle, and
    // updateTags is a no-op when it already matches.
    const projection = await projectSubtask(deps, exec, record, verdict.state)
    if (projection !== undefined) warnings.push(projection)
    if (!verdict.changed) {
      if (verdict.basis === 'probe-unknown' && verdict.reason !== undefined) notes.push(subtaskId + ': ' + verdict.reason)
      continue
    }
    changes.push({
      subtaskId,
      ...(record.taskKey === undefined ? {} : { taskKey: record.taskKey }),
      product: record.product,
      from: record.state,
      to: verdict.state,
      basis: verdict.basis,
      ...(verdict.reason === undefined ? {} : { reason: verdict.reason }),
    })
  }

  if (changes.length === 0 && boardUpdates.length === 0) {
    return { scanned, skipped, changed: [], flipped: [], yielded: takeover.marked, warnings, notes, ledger }
  }

  const settledNow: Array<{ subtaskId: string; record: SubtaskRecord; outcome: 'succeeded' | 'failed'; reason: string }> = []
  await updateLedger(deps.ledgerPath(), current => {
    for (const change of changes) {
      const target = current.subtasks[change.subtaskId]
      if (target === undefined || target.state !== change.from) continue
      target.state = change.to
      target.lastActivityAt = now
      if (change.to === 'failed' && change.reason !== undefined) {
        target.result = { ...(target.result ?? {}), reason: change.reason }
      }
      if ((change.to === 'done' || change.to === 'failed') && target.closed === undefined) {
        const outcome: 'succeeded' | 'failed' = change.to === 'done' ? 'succeeded' : 'failed'
        settledNow.push({ subtaskId: change.subtaskId, record: { ...target }, outcome, reason: change.reason ?? ('state ' + change.to) })
      }
    }
    for (const update of boardUpdates) {
      const target = current.subtasks[update.id]
      if (target === undefined || target.state !== update.from) continue
      target.state = update.to
      target.lastActivityAt = now
    }
  })
  ledger = await readLedgerSerialized(deps.ledgerPath())

  for (const change of changes) {
    const record = ledger.subtasks[change.subtaskId]
    if (record === undefined) continue
    void appendAudit(deps.auditDir(), 'state-change', {
      subtaskId: change.subtaskId,
      ...(change.taskKey === undefined ? {} : { taskKey: change.taskKey }),
      product: change.product,
      workspacePath: record.workspacePath,
      sessionId: record.sessionId,
      ...(record.cardId === undefined ? {} : { cardId: record.cardId }),
      actor: options.source ?? 'watchdog',
      mode: record.mode ?? 'session',
      detail: { from: change.from, to: change.to, basis: change.basis, reason: change.reason },
    })
    const warning = await projectSubtask(deps, exec, record, change.to)
    if (warning !== undefined) warnings.push(warning)
  }

  // The card must not lag behind the ledger: a terminal state settles the card with
  // its REASON, which is what the user could not read before.
  for (const entry of settledNow) {
    if (!readSwitch(config, 'boardMirror')) break
    const record = ledger.subtasks[entry.subtaskId]
    if (record?.cardId === undefined || record.cardId === '') continue
    if (record.settled !== undefined) continue
    const write = await deps.board().recordOutcome(exec, record.cardId, entry.outcome, entry.reason)
    if (write.ok) {
      await updateLedger(deps.ledgerPath(), current => {
        const target = current.subtasks[entry.subtaskId]
        if (target === undefined) return
        target.settled = { at: Date.now(), outcome: entry.outcome, cardId: record.cardId }
      })
    } else if (write.warning !== undefined) {
      warnings.push(write.warning)
    }
  }
  ledger = await readLedgerSerialized(deps.ledgerPath())

  for (const taskKey of new Set(changes.map(change => change.taskKey).filter((key): key is string => key !== undefined))) {
    const warning = await projectParent(deps, exec, ledger, taskKey)
    if (warning !== undefined) warnings.push(warning)
  }

  const flipped = changes.filter(change => change.to === 'stalled' && change.basis === 'waiting-expired').map(change => change.subtaskId)
  // No audit line here on purpose: whether a pass is worth a line depends on WHO ran
  // it. The timer logs every cycle (that is how "is it running?" becomes answerable);
  // a tool call logs only through its own events, so a busy caller cannot flood the
  // audit with "nothing happened" lines.
  return { scanned, skipped, changed: changes, flipped, yielded: takeover.marked, warnings, notes, ledger }
}

/** A long-poll handle: one judgement loop, no polling storm from the model. */
export interface WatchFilter {
  taskKey?: string
  subtaskId?: string
}

/** One observed difference between two snapshots. */
export interface WatchedChange {
  kind: 'added' | 'removed' | 'state' | 'question' | 'report' | 'card'
  subtaskId: string
  from?: string | number | null
  to?: string | number | null
  detail?: string
}

/** The shape compared between observations. */
interface Snapshot {
  states: Record<string, string>
  questions: Record<string, number>
  reports: Record<string, number>
  cards: Record<string, string>
}

/** Build one snapshot of the subtasks the filter selects. */
function snapshotOf(ledger: BossLedger, filter: WatchFilter, cardStatuses: Record<string, string>): Snapshot {
  const snapshot: Snapshot = { states: {}, questions: {}, reports: {}, cards: {} }
  for (const [id, record] of Object.entries(ledger.subtasks ?? {})) {
    if (record === undefined) continue
    if (filter.subtaskId !== undefined && id !== filter.subtaskId) continue
    if (filter.taskKey !== undefined && record.taskKey !== filter.taskKey) continue
    snapshot.states[id] = record.state
    snapshot.questions[id] = openQuestions(record).length
    snapshot.reports[id] = Object.keys(record.result ?? {}).length
    snapshot.cards[id] = cardStatuses[id] ?? record.cardId ?? ''
  }
  return snapshot
}

/** Diff two snapshots into readable changes. */
function diffSnapshots(before: Snapshot, after: Snapshot): WatchedChange[] {
  const changes: WatchedChange[] = []
  for (const id of Object.keys(after.states)) {
    if (before.states[id] === undefined) {
      changes.push({ kind: 'added', subtaskId: id, to: after.states[id] })
      continue
    }
    if (before.states[id] !== after.states[id]) changes.push({ kind: 'state', subtaskId: id, from: before.states[id], to: after.states[id] })
    if ((before.questions[id] ?? 0) !== (after.questions[id] ?? 0)) {
      changes.push({ kind: 'question', subtaskId: id, from: before.questions[id] ?? 0, to: after.questions[id] ?? 0 })
    }
    if ((before.reports[id] ?? 0) !== (after.reports[id] ?? 0)) {
      changes.push({ kind: 'report', subtaskId: id, from: before.reports[id] ?? 0, to: after.reports[id] ?? 0 })
    }
    if ((before.cards[id] ?? '') !== (after.cards[id] ?? '')) changes.push({ kind: 'card', subtaskId: id, from: before.cards[id] ?? '', to: after.cards[id] ?? '' })
  }
  for (const id of Object.keys(before.states)) {
    if (after.states[id] === undefined) changes.push({ kind: 'removed', subtaskId: id, from: before.states[id] })
  }
  return changes
}

/** Read every selected card's column, tolerating a missing board. */
async function cardStatuses(deps: WatchdogDeps, exec: unknown, ledger: BossLedger, filter: WatchFilter): Promise<Record<string, string>> {
  const statuses: Record<string, string> = {}
  if (!readSwitch(deps.config(), 'boardMirror')) return statuses
  for (const [id, record] of Object.entries(ledger.subtasks ?? {})) {
    if (record?.cardId === undefined || record.cardId === '') continue
    if (filter.subtaskId !== undefined && id !== filter.subtaskId) continue
    if (filter.taskKey !== undefined && record.taskKey !== filter.taskKey) continue
    const facts = await cardFacts(deps.board(), exec, record).catch(() => undefined)
    if (facts?.cardStatus !== undefined) statuses[id] = facts.cardStatus
  }
  return statuses
}

/** Baselines kept per filter key, so "since last observation" means something. */
const baselines = new Map<string, Snapshot>()

/**
 * Long-poll: wait for the next observable change instead of hammering the tools.
 *
 * The first call for a filter establishes the baseline and returns immediately, so
 * a caller can then wait; after that every call returns as soon as anything moves,
 * or after `timeoutMs` with an explicit "nothing changed". Each wait iteration runs
 * the SAME judgement pass, which means a turn that ends during the wait is noticed
 * within one iteration — the exact case a callback-only design misses.
 * @param deps - watchdog dependencies.
 * @param exec - the calling tool's run context.
 * @param filter - which subtasks to watch.
 * @param timeoutMs - already clamped by the caller.
 * @returns the changes, or an explicit timeout.
 */
export async function waitForChanges(
  deps: WatchdogDeps,
  exec: unknown,
  filter: WatchFilter,
  timeoutMs: number,
): Promise<{
  baseline: boolean
  timedOut: boolean
  waitedMs: number
  changes: WatchedChange[]
  scanned: number
  states: Record<string, string>
  note: string
}> {
  // A long poll is also an opportunity to heal a process whose timer never started.
  ensureWatchdog(deps, exec)
  const key = (filter.taskKey ?? '') + '|' + (filter.subtaskId ?? '')
  const started = Date.now()
  const deadline = started + timeoutMs
  const baseline = baselines.get(key)
  let scanned = 0

  const observe = async (): Promise<{ snapshot: Snapshot; ledger: BossLedger }> => {
    const report = await runPoll(deps, exec, { source: 'boss_watch' })
    scanned += report.scanned
    const ledger = report.ledger
    const statuses = await cardStatuses(deps, exec, ledger, filter)
    return { snapshot: snapshotOf(ledger, filter, statuses), ledger }
  }

  if (baseline === undefined) {
    const first = await observe()
    baselines.set(key, first.snapshot)
    return {
      baseline: true,
      timedOut: false,
      waitedMs: Date.now() - started,
      changes: [],
      scanned,
      states: first.snapshot.states,
      note: 'baseline established; call again to wait for the next change',
    }
  }

  let changes: WatchedChange[] = []
  let snapshot = baseline
  while (Date.now() < deadline) {
    const observed = await observe()
    changes = diffSnapshots(baseline, observed.snapshot)
    snapshot = observed.snapshot
    if (changes.length > 0) {
      baselines.set(key, snapshot)
      void appendAudit(deps.auditDir(), 'watch', {
        actor: 'boss-agent',
        ...(filter.taskKey === undefined ? {} : { taskKey: filter.taskKey }),
        ...(filter.subtaskId === undefined ? {} : { subtaskId: filter.subtaskId }),
        detail: { changes: changes.length, kinds: [...new Set(changes.map(change => change.kind))], waitedMs: Date.now() - started },
      })
      return { baseline: false, timedOut: false, waitedMs: Date.now() - started, changes, scanned, states: snapshot.states, note: 'changed' }
    }
    const remaining = deadline - Date.now()
    if (remaining <= 0) break
    await new Promise(resolve => setTimeout(resolve, Math.min(2000, remaining)))
  }
  baselines.set(key, snapshot)
  void appendAudit(deps.auditDir(), 'watch', {
    actor: 'boss-agent',
    ...(filter.taskKey === undefined ? {} : { taskKey: filter.taskKey }),
    ...(filter.subtaskId === undefined ? {} : { subtaskId: filter.subtaskId }),
    detail: { changes: 0, waitedMs: Date.now() - started, timedOut: true },
  })
  return { baseline: false, timedOut: true, waitedMs: Date.now() - started, changes: [], scanned, states: snapshot.states, note: 'no change within the window' }
}

/** Everything needed to answer "is the watchdog actually running?".
 *
 * This exists because the question was unanswerable: the timer silently stays quiet
 * when there is nothing to judge, and a cycle that throws only reached console.warn.
 * A health record has to distinguish "no work to do" from "the timer never started"
 * and from "it starts and dies every cycle".
 */
export interface WatchdogState {
  pid: number
  /** When this process last (re)started the timer. */
  appliedAt: number
  /** How many times startWatchdog ran for this store in this process (HMR re-applies). */
  applyCount: number
  /** Cycles completed in this process. */
  cycles: number
  /** When the last cycle FINISHED, carried across restarts through the state file. */
  lastPollAt?: number
  /** The last cycle failure, verbatim (message + first stack lines). */
  lastError?: string
  /** The configured interval this state was written for. */
  pollSeconds: number
  /** Why the timer is not running now, when it was stopped deliberately. */
  stoppedReason?: string
  /** How many times this process DISPOSED the timer (a hot reload does that). */
  disposeCount?: number
}

/** A live timer plus the state it accumulates. */
interface WatchdogInstance {
  handle: NodeJS.Timeout
  state: WatchdogState
}

/** One entry per store directory: a re-apply replaces its predecessor instead of
 * leaking a second timer (two timers would double every write and the audit). */
const instances = new Map<string, WatchdogInstance>()

/** Where the watchdog keeps its state, beside the ledger and the audit. */
export function watchdogStatePath(deps: WatchdogDeps): string {
  return join(deps.auditDir(), 'watchdog-state.json')
}

/** Read the state file, tolerating an absent or unreadable one. */
async function readStateFile(deps: WatchdogDeps): Promise<WatchdogState | undefined> {
  try {
    const text = await readFile(watchdogStatePath(deps), 'utf8')
    const parsed = JSON.parse(text) as WatchdogState
    return typeof parsed === 'object' && parsed !== null ? parsed : undefined
  } catch {
    return undefined
  }
}

/** Persist the state so another process (or a restarted one) can read it. */
async function writeStateFile(deps: WatchdogDeps, state: WatchdogState): Promise<void> {
  try {
    const path = watchdogStatePath(deps)
    const temp = path + '.tmp-' + process.pid
    await writeFile(temp, JSON.stringify(state, null, 2), 'utf8')
    await rename(temp, path)
  } catch (error) {
    await appendAudit(deps.auditDir(), 'error', { actor: 'watchdog', detail: { note: 'watchdog-state-write-failed: ' + messageOf(error) } })
  }
}

/** Keep only the head of a stack: enough to identify it, not enough to flood the audit. */
function errorDigest(error: unknown): string {
  const message = messageOf(error)
  const stack = error instanceof Error && typeof error.stack === 'string' ? error.stack.split('\n').slice(0, 4).join(' | ') : ''
  return stack === '' ? message : message + ' @ ' + stack
}

/**
 * Fault injection for the smoke test, and nothing else.
 *
 * The cycle is deliberately impossible to break from outside: every layer it touches
 * (ledger read, board, audit) swallows its own errors, so the error path this round
 * exists to make observable could never be exercised by corrupting a file. Rather
 * than leave the path untested, a string can be armed here and the next cycle throws
 * it verbatim — which is exactly what a real bug would look like.
 * @param message - the failure to raise on every cycle, or undefined to disarm.
 */
export function setWatchdogFault(message?: string): void {
  injectedFault = message
}

/** Whether a fault is armed (surfaced in health so a test never reads as a real one). */
export function watchdogFaultArmed(): boolean {
  return injectedFault !== undefined
}

let injectedFault: string | undefined

/** Run one timer cycle: judge, record, and NEVER throw out of the timer. */
async function cycleOnce(
  deps: WatchdogDeps,
  exec: unknown,
  instance: WatchdogInstance,
  onError?: (error: unknown) => void,
): Promise<void> {
  const state = instance.state
  try {
    if (injectedFault !== undefined) throw new Error(injectedFault)
    const report = await runPoll(deps, exec, { source: 'watchdog' })
    state.cycles += 1
    state.lastPollAt = Date.now()
    delete state.lastError
    // One line per cycle, always: an operator must be able to tell a quiet watch
    // from a dead one from the audit alone.
    await appendAudit(deps.auditDir(), 'poll', {
      actor: 'watchdog',
      detail: {
        scanned: report.scanned,
        skipped: report.skipped,
        changed: report.changed.length,
        yielded: report.yielded.length,
        warnings: report.warnings.length,
        cycles: state.cycles,
        pollSeconds: state.pollSeconds,
      },
    })
  } catch (error) {
    const digest = errorDigest(error)
    state.lastError = digest
    // A cycle that throws must be visible OUTSIDE this process: console.warn is not
    // an observation channel for somebody reading the board from a browser.
    await appendAudit(deps.auditDir(), 'watchdog-error', {
      actor: 'watchdog',
      detail: {
        error: messageOf(error),
        stack: error instanceof Error && typeof error.stack === 'string' ? error.stack.split('\\n').slice(0, 8) : [],
        cycles: state.cycles,
        pollSeconds: state.pollSeconds,
      },
    })
    onError?.(error)
  } finally {
    await writeStateFile(deps, state)
  }
}

/** The watchdog timer handle. */
export interface WatchdogHandle {
  stop(reason?: string): void
  /** Cycles completed so far, for the audit and the smoke. */
  cycles(): number
}

/**
 * Start (or RESTART) the background judgement loop for this store.
 *
 * Idempotent on purpose: a hot reload runs apply again, and starting a second timer
 * would double every write. The previous instance is stopped first, and the counters
 * carry over through the state file so "when was the last poll" survives a restart.
 * @param deps - watchdog dependencies.
 * @param exec - the run context the board writes should carry.
 * @param onError - called with a failed cycle, for the host log.
 * @returns the handle, or undefined when the timer is disabled (`pollSeconds: 0`).
 */
export function startWatchdog(
  deps: WatchdogDeps,
  exec: unknown,
  onError?: (error: unknown) => void,
): WatchdogHandle | undefined {
  const seconds = readPollSeconds(deps.config())
  const key = deps.auditDir()
  const previous = instances.get(key)
  const carried: WatchdogState | undefined = previous?.state
  if (previous !== undefined) {
    clearInterval(previous.handle)
    previous.state.stoppedReason = 'restarted'
    instances.delete(key)
  }
  if (seconds <= 0) {
    // Record the decision too: "disabled" and "never started" are different answers.
    if (carried !== undefined) {
      carried.stoppedReason = 'pollSeconds=0'
      void writeStateFile(deps, carried)
    }
    return undefined
  }
  const state: WatchdogState = {
    pid: process.pid,
    appliedAt: Date.now(),
    applyCount: (carried?.applyCount ?? 0) + 1,
    cycles: 0,
    ...(carried?.lastPollAt === undefined ? {} : { lastPollAt: carried.lastPollAt }),
    pollSeconds: seconds,
    ...(carried?.disposeCount === undefined ? {} : { disposeCount: carried.disposeCount }),
  }
  let running = false
  const timer = setInterval(() => {
    // One slow cycle must not stack: the next tick skips while this one is open.
    if (running) return
    running = true
    void cycleOnce(deps, exec, { handle: timer, state }, onError).finally(() => {
      running = false
    })
  }, seconds * 1000)
  // A background timer must never keep the process alive on its own.
  if (typeof timer === 'object' && timer !== null && 'unref' in timer) (timer as unknown as { unref(): void }).unref()
  const instance: WatchdogInstance = { handle: timer, state }
  instances.set(key, instance)
  void writeStateFile(deps, state)
  return {
    stop: (reason?: string) => {
      clearInterval(timer)
      state.stoppedReason = reason ?? 'stopped'
      state.disposeCount = (state.disposeCount ?? 0) + 1
      instances.delete(key)
      void writeStateFile(deps, state)
    },
    cycles: () => state.cycles,
  }
}

/**
 * Make sure THIS process has a live timer, starting one if it does not.
 *
 * This is the belt to apply()'s braces: a hot reload can re-register the tools
 * without re-running the plugin, and then the tool face is new while no timer
 * exists. Any tool call that needs the watchdog calls this, so the first call heals
 * the process instead of leaving it silently unwatched.
 * @param deps - watchdog dependencies.
 * @param exec - the run context the board writes should carry.
 * @param onError - called with a failed cycle, for the host log.
 * @returns the handle, or undefined when the timer is disabled.
 */
export function ensureWatchdog(
  deps: WatchdogDeps,
  exec: unknown,
  onError?: (error: unknown) => void,
): WatchdogHandle | undefined {
  const existing = instances.get(deps.auditDir())
  const seconds = readPollSeconds(deps.config())
  if (existing !== undefined && existing.state.pollSeconds === seconds && seconds > 0) return {
    stop: (reason?: string) => {
      clearInterval(existing.handle)
      existing.state.stoppedReason = reason ?? 'stopped'
      existing.state.disposeCount = (existing.state.disposeCount ?? 0) + 1
      instances.delete(deps.auditDir())
      void writeStateFile(deps, existing.state)
    },
    cycles: () => existing.state.cycles,
  }
  return startWatchdog(deps, exec, onError)
}

/** The answer to "is the watchdog running, and if not, why not?". */
export interface WatchdogHealth {
  pid: number
  pollSeconds: number
  watchdogStarted: boolean
  cycles: number
  lastPollAt?: number
  lastPollAgoMs?: number
  lastError?: string
  appliedAt?: number
  applyCount?: number
  stoppedReason?: string
  disposeCount?: number
  nonTerminalSubtasks: number
  restartSuspected: boolean
  /** The rules that fired, in words, so the verdict is never a bare boolean. */
  restartReasons: string[]
  stateFile: string
  /** Whether the state came from this process or only from the file on disk. */
  stateSource: 'memory' | 'file' | 'none'
}

/**
 * Judge the watchdog itself.
 *
 * Rules (all of them are ORed; each one adds its own sentence to restartReasons):
 * - `watchdog-not-started`: pollSeconds > 0 but this process has no timer;
 * - `poll-overdue`: a non-terminal subtask exists and the last poll is older than
 *   3 x pollSeconds, so work is waiting on a timer that is not coming;
 * - `watchdog-stopped`: the timer was explicitly stopped (a hot reload disposes it)
 *   while a timer is still configured.
 * With `pollSeconds: 0` none of them can fire: a disabled watchdog is healthy.
 * @param deps - watchdog dependencies.
 * @param nonTerminalSubtasks - how many subtasks still need watching.
 * @returns the health record.
 */
export async function watchdogHealth(deps: WatchdogDeps, nonTerminalSubtasks: number): Promise<WatchdogHealth> {
  const seconds = readPollSeconds(deps.config())
  const instance = instances.get(deps.auditDir())
  // The file is always consulted: "when did the store last get polled" is a property
  // of the store, not of this process, and a restart must not look like a stall or
  // hide one.
  const fromFile = await readStateFile(deps)
  const memory = instance?.state
  const state = memory ?? fromFile
  const now = Date.now()
  const candidates = [memory?.lastPollAt, fromFile?.lastPollAt].filter((value): value is number => typeof value === 'number')
  const lastPollAt = candidates.length === 0 ? undefined : Math.max(...candidates)
  const lastPollAgoMs = lastPollAt === undefined ? undefined : now - lastPollAt
  const started = instance !== undefined
  const reasons: string[] = []
  if (seconds > 0 && !started) {
    reasons.push('watchdog-not-started: pollSeconds=' + seconds + ' but this process has no timer (pid ' + process.pid + ')')
  }
  if (seconds > 0 && nonTerminalSubtasks > 0 && lastPollAgoMs !== undefined && lastPollAgoMs > seconds * 3000) {
    reasons.push('poll-overdue: ' + nonTerminalSubtasks + ' subtask(s) still need watching and the last poll was ' + Math.round(lastPollAgoMs / 1000) + 's ago (> 3 x ' + seconds + 's)')
  }
  if (seconds > 0 && state?.stoppedReason !== undefined && state.stoppedReason !== 'restarted') {
    reasons.push('watchdog-stopped: ' + state.stoppedReason)
  }
  return {
    pid: process.pid,
    pollSeconds: seconds,
    watchdogStarted: started,
    cycles: instance?.state.cycles ?? 0,
    ...(lastPollAt === undefined ? {} : { lastPollAt, lastPollAgoMs }),
    ...(state?.lastError === undefined ? {} : { lastError: state.lastError }),
    ...(state?.appliedAt === undefined ? {} : { appliedAt: state.appliedAt }),
    ...(state?.applyCount === undefined ? {} : { applyCount: state.applyCount }),
    ...(state?.stoppedReason === undefined ? {} : { stoppedReason: state.stoppedReason }),
    ...(state?.disposeCount === undefined ? {} : { disposeCount: state.disposeCount }),
    nonTerminalSubtasks,
    restartSuspected: reasons.length > 0,
    restartReasons: reasons,
    stateFile: watchdogStatePath(deps),
    stateSource: instance === undefined ? (fromFile === undefined ? 'none' : 'file') : 'memory',
  }
}
