/**
 * The boss-agent ledger: ~/.dsh/boss-agent/ledger.json.
 *
 * The schema is the one fixed by the M0 spec and is written verbatim:
 *   { version: 1, tasks: {}, subtasks: { <subtaskId>: { ... } } }
 *
 * Every write is atomic (fresh temp file in the same directory, then rename),
 * so a crash mid-write can never leave a half-written ledger behind. Reads are
 * serialized against writes through one in-process queue: a dispatch, a status
 * refresh and a collect can overlap inside one Host process.
 *
 * @module dsh-boss-agent/ledger
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

/** Lifecycle of one dispatched subtask. */
export type SubtaskState = 'queued' | 'running' | 'waiting_answer' | 'done' | 'failed' | 'blocked' | 'stalled'

/** Git state recorded at dispatch time (M0 records the branch only; see the README gap list). */
export interface SubtaskBaseline {
  branch: string
  dirtyFiles: number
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
}

/** The whole ledger document. */
export interface BossLedger {
  version: 1
  tasks: Record<string, unknown>
  subtasks: Record<string, SubtaskRecord>
}

/** Absolute path of the ledger: `~/.dsh/boss-agent/ledger.json`. */
export function defaultLedgerPath(home: string = homedir()): string {
  return join(home, '.dsh', 'boss-agent', 'ledger.json')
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
      tasks: typeof parsed.tasks === 'object' && parsed.tasks !== null ? parsed.tasks : {},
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
