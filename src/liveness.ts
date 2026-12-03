/**
 * The liveness matrix: one function that decides what a subtask's state SHOULD be.
 *
 * There are exactly two reasons this exists as a pure function instead of living
 * inside boss_status:
 *   1. the background watchdog, boss_status, boss_collect and boss_watch must
 *      never disagree — a worker's fate cannot depend on which tool happened to
 *      look at it;
 *   2. a pure decision can be replayed read-only over somebody else's ledger
 *      (see test/m4-audit-guess.mjs), which is how a fix like this gets audited
 *      before it is allowed to write anything.
 *
 * The order below IS the specification; each rule names its basis string, and the
 * basis is what the audit line records, so a state change can always be traced
 * back to the rule that made it.
 *
 * @module dsh-boss-agent/liveness
 */
import type { SessionEvent } from './gateway.ts'
import { lastTurnEnd, turnClosed } from './gateway.ts'
import type { Question, SubtaskRecord, SubtaskState } from './ledger.ts'
import { openQuestions } from './questions.ts'

/** What the probe learned about the child session. */
export type Probe =
  /** The session is readable; these are its newest events. */
  | { kind: 'ok'; events: SessionEvent[] }
  /** The session controller cannot find it any more. */
  | { kind: 'lost'; reason: string }
  /** The probe itself failed (gateway down, transient error): decide nothing. */
  | { kind: 'unknown'; reason: string }

/** Why a verdict was reached. Recorded in the audit so it is never a mystery. */
export type Basis =
  | 'terminal'
  | 'closed'
  | 'board-fallback'
  | 'yielded'
  | 'session-lost'
  | 'ended-without-report'
  | 'questions-open'
  | 'waiting-expired'
  | 'waiting-stale-state'
  | 'silent'
  | 'stalled-hold'
  | 'awaiting-resume'
  | 'unchanged'
  | 'probe-unknown'

/** One judgement. */
export interface LivenessVerdict {
  state: SubtaskState
  basis: Basis
  reason?: string
  changed: boolean
}

/** States nothing may move again. */
export const TERMINAL_STATES: readonly SubtaskState[] = ['done', 'failed', 'blocked']

/** Inputs of one judgement. */
export interface LivenessInput {
  record: SubtaskRecord
  probe: Probe
  /** Whether the child's last reply carries a parseable report (only read when needed). */
  lastReplyHasReport: boolean
  now: number
  stallMinutes: number
  waitingMinutes: number
}

/** The oldest open question's timestamp, or undefined. */
function oldestQuestion(open: readonly Question[]): number | undefined {
  return open.reduce<number | undefined>((value, question) => (value === undefined ? question.askedAt : Math.min(value, question.askedAt)), undefined)
}

/**
 * Decide what this subtask's state should be, in the fixed order of the matrix.
 *
 * 1. terminal / closed / yielded / board-fallback  → never rewritten
 * 2. `waiting_answer` with no open question        → running (stale state repair)
 * 3. `waiting_answer` past waitingMinutes          → stalled (question kept)
 * 4. probe unknown                                → no decision
 * 5. session gone                                 → failed / session-lost  (immediately)
 * 6. turn ended: open question                    → waiting_answer
 *    turn ended: no report                        → failed / ended-without-report (immediately)
 * 7. no new event for stallMinutes                → stalled
 * 8. otherwise                                    → unchanged
 * @param input - the record, the probe and the configured windows.
 * @returns the verdict, including which rule produced it.
 */
export function judgeLiveness(input: LivenessInput): LivenessVerdict {
  const record = input.record
  const unchanged = (basis: Basis, reason?: string): LivenessVerdict => ({
    state: record.state,
    basis,
    ...(reason === undefined ? {} : { reason }),
    changed: false,
  })

  if (record.mode === 'board-fallback') return unchanged('board-fallback')
  if (record.yielded !== undefined) return unchanged('yielded')
  if (record.closed !== undefined) return unchanged('closed')
  if (TERMINAL_STATES.includes(record.state)) return unchanged('terminal')

  const open = openQuestions(record)

  if (record.state === 'waiting_answer') {
    const oldest = oldestQuestion(open)
    if (oldest === undefined) {
      return { state: 'running', basis: 'waiting-stale-state', reason: 'waiting_answer with no open question', changed: true }
    }
    if (input.now - oldest > input.waitingMinutes * 60_000) {
      return {
        state: 'stalled',
        basis: 'waiting-expired',
        reason: 'question ' + (open[0]?.id ?? '') + ' waited longer than ' + input.waitingMinutes + ' minute(s) without an answer',
        changed: true,
      }
    }
    return unchanged('unchanged')
  }

  if (input.probe.kind === 'unknown') return unchanged('probe-unknown', input.probe.reason)

  // A stalled record stays stalled until something NEW happens (a session event, a
  // delivered report) or a human answers it (boss_answer sets running explicitly).
  // Without this the turn-closed rule below would drag it back to waiting_answer on
  // every pass, and "stalled" could never be observed for more than one cycle.
  if (record.state === 'stalled') {
    const hasReport = Object.keys(record.result ?? {}).length > 0 || input.lastReplyHasReport
    if (!hasReport) {
      return unchanged('stalled-hold', 'stalled: nothing has been delivered since the stall was recorded (answer it, or close it)')
    }
  }
  if (input.probe.kind === 'lost') {
    return { state: 'failed', basis: 'session-lost', reason: 'session-lost: ' + input.probe.reason, changed: true }
  }

  if (turnClosed(input.probe.events)) {
    // The turn that ended must be NEWER than the last thing we delivered into the
    // session. Otherwise we are looking at the gap between "boss_answer delivered"
    // and "child started its next turn", which is not a dead worker.
    const endedAt = lastTurnEnd(input.probe.events)
    if (endedAt !== undefined && record.lastNudgeAt !== undefined && endedAt <= record.lastNudgeAt) {
      return unchanged('awaiting-resume', 'the last turn ended before the boss delivered its answer; the child has not started its next turn yet')
    }
    if (open.length > 0) {
      return { state: 'waiting_answer', basis: 'questions-open', reason: 'turn ended with ' + open.length + ' open question(s)', changed: true }
    }
    const hasReport = Object.keys(record.result ?? {}).length > 0 || input.lastReplyHasReport
    if (!hasReport) {
      return {
        state: 'failed',
        basis: 'ended-without-report',
        reason: 'ended-without-report: the last turn ended and the worker delivered no structured report',
        changed: true,
      }
    }
    return unchanged('unchanged')
  }

  const newest = input.probe.events.reduce<number>((value, event) => Math.max(value, event.time), record.lastActivityAt)
  if (input.now - newest > input.stallMinutes * 60_000) {
    return {
      state: 'stalled',
      basis: 'silent',
      reason: 'silent: no session event for longer than ' + input.stallMinutes + ' minute(s)',
      changed: true,
    }
  }
  return unchanged('unchanged')
}

/** Whether a state ends a subtask's life (used by counts, progress and finish). */
export function isSettled(state: SubtaskState): boolean {
  return state === 'done' || state === 'failed' || state === 'blocked' || state === 'yielded'
}
