/**
 * The boss-agent ledger: ~/.dsh/boss-agent/ledger.json.
 *
 * Schema stays `version: 1` across M0 → M1. M1 only ADDS optional fields, so a
 * ledger written by M0 keeps loading unchanged: {@link readLedger} copies the two
 * maps verbatim and never validates a record, and every M1 reader treats its
 * new fields as optional. Deciding otherwise would have meant a migration for a
 * file whose only consumer is this plugin.
 *
 * Every write is atomic (fresh temp file in the same directory, then rename), so
 * a crash mid-write can never leave a half-written ledger behind. Reads are
 * serialized against writes through one in-process queue: a dispatch, a status
 * refresh and a collect can overlap inside one Host process.
 *
 * @module dsh-boss-agent/ledger
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

/** Lifecycle of one dispatched subtask. */
export type SubtaskState = 'queued' | 'running' | 'waiting_answer' | 'done' | 'failed' | 'blocked' | 'stalled' | 'yielded'

/**
 * One question a worker raised through `boss_ask_parent`.
 *
 * The question is the durable half of the answer channel: it stays in the ledger
 * after it is answered or after its subtask turns `stalled`, so a late answer, a
 * summary, or a human reading the ledger all see what was asked.
 */
export interface Question {
  id: string
  text: string
  askedAt: number
  state: 'open' | 'answered'
  options?: string[]
  context?: string
  answeredAt?: number
  answer?: string
}

/** Record of a third party (a board run, a human, another agent) driving a subtask. */
export interface YieldRecord {
  at: number
  /** Who took over, as the board recorded it. */
  by: string
  /** The foreign execution id, when the board exposed one. */
  executionId?: string
  reason: string
}

/**
 * Git state recorded at dispatch time.
 *
 * `digest`/`sample` are the SUMMARY M1 keeps in the ledger on purpose: the target
 * workspaces carry hundreds of uncommitted paths, so the full path list lives in
 * a per-subtask audit file (`baseline/<subtaskId>.json`) instead of bloating the
 * ledger. M0 wrote only `branch`/`dirtyFiles`, so both new fields are optional.
 */
export interface SubtaskBaseline {
  branch: string
  dirtyFiles: number
  /** Short hash of the sorted porcelain path list (change detector, not security). */
  digest?: string
  /** First few dirty paths, for a human reading the ledger. */
  sample?: string[]
  /** Why the snapshot could not be taken (not a git repo, git missing, ...). */
  reason?: string
  capturedAt?: number
}

/** What boss_close actually managed to do. */
export interface CloseRecord {
  at: number
  cancelled: boolean
  archived: boolean
  reason?: string
}

/** One dispatched subtask record. */
export interface SubtaskRecord {
  product: string
  goal: string
  workspacePath: string
  workspaceId: string
  branch: string
  sessionId: string
  state: SubtaskState
  createdAt: number
  lastActivityAt: number
  baseline: SubtaskBaseline
  result: Record<string, unknown>
  prompt: string
  /** Task-board card holding this subtask (M1). */
  cardId?: string
  /** Task-board parent card of the boss task this subtask belongs to (M1). */
  parentCardId?: string
  /** Declared boundary, kept so collect can judge the diff without the caller repeating it (M1). */
  boundary?: string[]
  /** Agent preset the child session was composed from (M1). */
  agentPreset?: string
  /** Set once the subtask was settled onto the task board, so it is settled exactly once (M1). */
  settled?: { at: number; outcome: 'succeeded' | 'failed'; cardId?: string }
  /** How boss_close ended it (M1). */
  closed?: CloseRecord
  /** The boss task this subtask belongs to (M2; absent on M0/M1 records). */
  taskKey?: string
  /**
   * Who executes this subtask (M3): `session` means the plugin created the child
   * session and drives it; `board-fallback` means the task board's cascade owns
   * the card and this plugin only reads it. Absent on M0/M1/M2 records, which were
   * all session mode.
   */
  mode?: 'session' | 'board-fallback'
  /** Which channel wrote {@link result} (M2; absent on records collected before it). */
  reportChannel?: 'boss_report' | 'reply-json-block'
  /** Questions raised through boss_ask_parent (M2). */
  questions?: Question[]
  /** Set when a third party took the subtask over (M2). */
  yielded?: YieldRecord
  /** Non-fatal problems raised at dispatch time, so a later collect can repeat them (M1). */
  warnings?: string[]
  /**
   * When the boss last delivered something INTO this child session (boss_answer).
   *
   * The judgement needs it to tell "the worker is thinking about my answer" from
   * "its turn ended and it delivered nothing": without it, the window between
   * delivering an answer and the child starting its next turn looks exactly like a
   * dead worker, and the subtask would be failed out from under a live session.
   */
  lastNudgeAt?: number
}

/**
 * One boss task: the anchor a family of subtasks shares.
 *
 * It exists so several dispatches can land on ONE parent card (the board's own
 * tree is parent → children, and creating a parent per dispatch would give the
 * board a pile of one-child parents that say nothing). `taskKey` is caller-
 * supplied when they already know the task, or generated per dispatch otherwise.
 */
export interface BossTaskRecord {
  taskKey: string
  title: string
  goal: string
  product: string
  parentCardId?: string
  createdAt: number
  updatedAt: number
  subtaskIds: string[]
  /** Set by boss_finish once the parent card is settled (M3). */
  finished?: { at: number; outcome: 'succeeded' | 'failed'; cardId?: string; summary: string }
}

/** The whole ledger document. */
export interface BossLedger {
  version: 1
  tasks: Record<string, BossTaskRecord>
  subtasks: Record<string, SubtaskRecord>
}

/** Absolute path of the ledger: `~/.dsh/boss-agent/ledger.json`. */
export function defaultLedgerPath(home: string = homedir()): string {
  // `DSH_BOSS_AGENT_HOME` exists so a test process can keep its own ledger instead
  // of writing into the ledger the live process is using. It is a test seam, not a
  // feature: nothing in production sets it, and the default is unchanged.
  const override = process.env.DSH_BOSS_AGENT_HOME
  if (override !== undefined && override !== '') return join(override, 'ledger.json')
  return join(home, '.dsh', 'boss-agent', 'ledger.json')
}

/** Absolute directory of the plugin's audit files (baseline snapshots, preset report). */
export function defaultAuditDir(home: string = homedir()): string {
  const override = process.env.DSH_BOSS_AGENT_HOME
  if (override !== undefined && override !== '') return override
  return join(home, '.dsh', 'boss-agent')
}

/** An empty document. */
export function emptyLedger(): BossLedger {
  return { version: 1, tasks: {}, subtasks: {} }
}

/** Serialize every ledger operation of this process. */
let queue: Promise<unknown> = Promise.resolve()

/** Run one ledger operation after every previously queued one. */
function serialized<T>(operation: () => Promise<T>): Promise<T> {
  const run = queue.then(operation, operation)
  queue = run.catch(() => undefined)
  return run
}

/** Read the ledger, degrading a missing or unreadable file to an empty one. */
export async function readLedger(path: string = defaultLedgerPath()): Promise<BossLedger> {
  try {
    const text = await readFile(path, 'utf8')
    const parsed = JSON.parse(text) as Partial<BossLedger> | null
    if (parsed === null || typeof parsed !== 'object') return emptyLedger()
    return {
      version: 1,
      // Copied verbatim: M0 left `tasks` empty and never validated it, so an old
      // document still loads and a partially shaped entry is the caller's problem,
      // not a reason to refuse the whole ledger.
      tasks: (typeof parsed.tasks === 'object' && parsed.tasks !== null ? parsed.tasks : {}) as Record<string, BossTaskRecord>,
      subtasks: typeof parsed.subtasks === 'object' && parsed.subtasks !== null ? parsed.subtasks : {},
    }
  } catch {
    return emptyLedger()
  }
}

/** Write the ledger atomically: temp file in the same directory, then rename. */
export async function writeLedger(path: string, ledger: BossLedger): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  const temp = path + '.tmp-' + process.pid + '-' + Math.random().toString(36).slice(2)
  await writeFile(temp, JSON.stringify(ledger, null, 2) + '\n', 'utf8')
  await rename(temp, path)
}

/** Read, mutate and atomically write the ledger in one serialized step. */
export async function updateLedger<T>(
  path: string,
  mutate: (ledger: BossLedger) => T | Promise<T>,
): Promise<T> {
  return serialized(async () => {
    const ledger = await readLedger(path)
    const result = await mutate(ledger)
    await writeLedger(path, ledger)
    return result
  })
}

/** Serialized read of the current document. */
export function readLedgerSerialized(path: string = defaultLedgerPath()): Promise<BossLedger> {
  return serialized(() => readLedger(path))
}

/** Write one audit file next to the ledger, atomically. */
export async function writeAuditFile(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  const temp = path + '.tmp-' + process.pid + '-' + Math.random().toString(36).slice(2)
  await writeFile(temp, JSON.stringify(value, null, 2) + '\n', 'utf8')
  await rename(temp, path)
}

/** Read one audit file, or undefined when it is absent or unreadable. */
export async function readAuditFile<T>(path: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as T
  } catch {
    return undefined
  }
}
