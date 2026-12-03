/**
 * Yield detection: a subtask the boss no longer owns.
 *
 * The board stays the authority over who is driving a card. When a card the boss
 * dispatched gains an execution the plugin did not record — a human clicked "run"
 * in the GUI, another agent settled it, a cascade picked it up — the plugin must
 * stand down instead of writing into a workspace someone else is editing. That
 * is a code path here, not a promise in a prompt: M1 only wrote the caveat into
 * the parent card's prompt.
 *
 * "Ours" is exact and deliberately narrow: an execution is the boss agent's own
 * only when the board recorded it as `external` AND `initiatedBy` is
 * `boss-agent`. Anything else on a card created at dispatch time is a takeover.
 *
 * @module dsh-boss-agent/takeover
 */
import type { BoardBridge } from './board.ts'
import type { SubtaskRecord, YieldRecord } from './ledger.ts'

/** The tag every execution the plugin records carries. */
export const BOSS_AGENT_INITIATOR = 'boss-agent'

/** One execution as `task_board_get` projects it. */
interface ExecutionView {
  id?: string
  startedAt?: number
  endedAt?: number
  result?: string
  initiatedBy?: string
  external?: boolean
  sessionId?: string
}

/** Whether one execution is the boss agent's own record. */
function isOurs(execution: ExecutionView): boolean {
  return execution.external === true && execution.initiatedBy === BOSS_AGENT_INITIATOR
}

/**
 * Look for a takeover of one subtask's card.
 *
 * A card that does not exist (board off, card archived away) is NOT a takeover:
 * there is simply nothing to yield to. A read failure is not a takeover either —
 * it is reported to the caller as `error` so the caller can say so instead of
 * inventing a verdict.
 * @param board - the board bridge.
 * @param exec - the calling tool's run context.
 * @param record - the subtask's ledger record.
 * @returns the takeover, when one happened.
 */
export async function detectTakeover(
  board: BoardBridge,
  exec: unknown,
  record: SubtaskRecord,
): Promise<{ yielded?: YieldRecord; error?: string }> {
  if (record.cardId === undefined || record.cardId === '') return {}
  const card = await board.readCard(exec, record.cardId) as
    | { ok?: unknown; task?: { executions?: ExecutionView[] } }
    | undefined
  if (card === undefined) return { error: 'board-read-unavailable: could not read card ' + record.cardId + ', so takeover could not be checked' }
  const executions = card.task?.executions ?? []
  const foreign = executions.filter(execution => !isOurs(execution))
  if (foreign.length === 0) return {}
  const first = foreign[0]
  return {
    yielded: {
      at: Date.now(),
      by: typeof first.initiatedBy === 'string' && first.initiatedBy !== '' ? first.initiatedBy : 'third-party',
      ...(first.id === undefined ? {} : { executionId: first.id }),
      reason: 'another party executed card ' + record.cardId + ' (' + foreign.length + ' foreign execution(s)); the boss agent stands down and stops driving this subtask',
    },
  }
}
