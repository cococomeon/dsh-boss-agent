/**
 * The question channel: what a worker asks, and what the boss answers.
 *
 * A worker never talks to the user. It raises a question through
 * `boss_ask_parent`, which parks the subtask in `waiting_answer` and records the
 * question durably in the ledger; the boss collects every open question with
 * `boss_inbox` (one batch, one interruption of the human), answers them with
 * `boss_answer`, and the answer is delivered into the SAME child session as a
 * user message, so the worker continues from where it stopped.
 *
 * Two lifecycle rules live here rather than in a tool, because three tools and
 * the status refresh all have to agree on them:
 *   - an unanswered question older than `waitingMinutes` turns its subtask
 *     `stalled` and KEEPS the question (a late answer is still useful);
 *   - an answered question never re-opens, and the subtask returns to `running`.
 *
 * @module dsh-boss-agent/questions
 */
import type { BossLedger, Question, SubtaskRecord } from './ledger.ts'

/** Find the subtask a session belongs to. */
export function subtaskBySession(
  ledger: BossLedger,
  sessionId: string,
): { subtaskId: string; record: SubtaskRecord } | undefined {
  for (const [subtaskId, record] of Object.entries(ledger.subtasks ?? {})) {
    if (record?.sessionId === sessionId) return { subtaskId, record }
  }
  return undefined
}

/** The questions a worker may still get an answer to. */
export function openQuestions(record: SubtaskRecord): Question[] {
  return (record.questions ?? []).filter(question => question.state === 'open')
}

/**
 * Turn every overdue `waiting_answer` subtask into `stalled`, keeping its
 * questions.
 *
 * Mutates the ledger document in place; the caller owns the write. Returns the
 * ids it flipped so a caller can report what changed instead of silently
 * rewriting state.
 * @param ledger - the ledger document to update.
 * @param waitingMinutes - configured waiting window.
 * @param now - current epoch milliseconds.
 * @returns the subtask ids that flipped.
 */
export function expireWaiting(ledger: BossLedger, waitingMinutes: number, now: number): string[] {
  const limitMs = waitingMinutes * 60_000
  const flipped: string[] = []
  for (const [subtaskId, record] of Object.entries(ledger.subtasks ?? {})) {
    if (record === undefined || record.state !== 'waiting_answer') continue
    const open = openQuestions(record)
    if (open.length === 0) {
      // Waiting with nothing to wait for is a stale state, not a question: put it
      // back to running so the boss keeps driving it.
      record.state = 'running'
      flipped.push(subtaskId)
      continue
    }
    const oldest = open.reduce((value, question) => Math.min(value, question.askedAt), Number.MAX_SAFE_INTEGER)
    if (now - oldest > limitMs) {
      record.state = 'stalled'
      flipped.push(subtaskId)
    }
  }
  return flipped
}

/** One question as a caller sees it. */
export interface QuestionView {
  questionId: string
  subtaskId: string
  taskKey?: string
  product: string
  workspacePath: string
  question: string
  context?: string
  options?: string[]
  askedAt: number
  waitedMs: number
  waitedMinutes: number
  state: Question['state']
  stateOfSubtask: string
}

/**
 * Project one open question.
 * @param subtaskId - the subtask that asked.
 * @param record - its ledger record.
 * @param question - the question.
 * @param now - current epoch milliseconds.
 * @returns the view a boss tool returns.
 */
export function questionView(subtaskId: string, record: SubtaskRecord, question: Question, now: number): QuestionView {
  const waitedMs = Math.max(0, now - question.askedAt)
  return {
    questionId: question.id,
    subtaskId,
    ...(record.taskKey === undefined ? {} : { taskKey: record.taskKey }),
    product: record.product,
    workspacePath: record.workspacePath,
    question: question.text,
    ...(question.context === undefined ? {} : { context: question.context }),
    ...(question.options === undefined ? {} : { options: question.options }),
    askedAt: question.askedAt,
    waitedMs,
    waitedMinutes: Math.round((waitedMs / 60_000) * 10) / 10,
    state: question.state,
    stateOfSubtask: record.state,
  }
}

/** Build one question record. */
export function newQuestion(input: { text: string; options?: string[]; context?: string; now: number }): Question {
  return {
    id: 'q-' + crypto.randomUUID(),
    text: input.text,
    askedAt: input.now,
    state: 'open',
    ...(input.options === undefined || input.options.length === 0 ? {} : { options: input.options }),
    ...(input.context === undefined || input.context.trim() === '' ? {} : { context: input.context }),
  }
}
