/**
 * The git side of a dispatch: the pre-dispatch baseline and the collect-time diff.
 *
 * Every product workspace on this machine carries hundreds of uncommitted
 * paths as a matter of course, so "the workspace is dirty" can never be the
 * failure signal — only the INCREMENT against the dispatch-time snapshot can.
 * That is why nothing here parses "clean" as success.
 *
 * The full path list is captured once and stored in an audit file beside the
 * ledger; carrying it inside the ledger would make every ledger write O(files)
 * for a workspace with thousands of in-flight paths.
 *
 * @module dsh-boss-agent/git
 */
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { promisify } from 'node:util'

const run = promisify(execFile)

/** Git's own cap on a porcelain line list this module will accept from one directory. */
const MAX_FILES = 20000

/** The workspace's git state at one instant. */
export interface GitState {
  /** Branch name, or '' for a detached HEAD / not a repository. */
  branch: string
  /** Sorted, de-duplicated workspace-relative paths git reports as changed. */
  files: string[]
  /** Short digest of {@link files}, so two snapshots compare in one string. */
  digest: string
  /** Why the snapshot is empty, when it could not be taken. */
  reason?: string
}

/** Normalize one `git status --porcelain` line to its path. */
function porcelainPath(line: string): string | undefined {
  if (line.length < 4) return undefined
  // The status columns are fixed width; the path starts at column 4. A rename
  // reports `old -> new` and the NEW path is the one that must be judged.
  let path = line.slice(3)
  const arrow = path.indexOf(' -> ')
  if (arrow !== -1) path = path.slice(arrow + 4)
  path = path.trim()
  if (path.startsWith('"') && path.endsWith('"')) path = path.slice(1, -1)
  return path === '' ? undefined : path
}

/** Digest of one sorted path list. */
export function digestOf(files: readonly string[]): string {
  return createHash('sha256').update([...files].sort().join('\n')).digest('hex').slice(0, 16)
}

/**
 * Read one directory's git state.
 *
 * A directory that is not a git repository is NOT an error of the dispatch: it
 * is recorded as a snapshot with a `reason`, so `boss_collect` can say "no
 * boundary check was possible" instead of pretending the diff was empty.
 * @param dir - absolute workspace path.
 * @returns the branch, the sorted changed-path list and its digest.
 */
export async function readGitState(dir: string): Promise<GitState> {
  let porcelain: string
  try {
    const result = await run('git', ['-C', dir, 'status', '--porcelain'], { maxBuffer: 64 * 1024 * 1024 })
    porcelain = String(result.stdout)
  } catch (error) {
    return { branch: '', files: [], digest: digestOf([]), reason: 'git status failed: ' + messageOf(error) }
  }
  const files: string[] = []
  for (const line of porcelain.split('\n')) {
    const path = porcelainPath(line)
    if (path !== undefined) files.push(path)
    if (files.length >= MAX_FILES) break
  }
  files.sort()
  let branch = ''
  let reason: string | undefined
  try {
    const result = await run('git', ['-C', dir, 'branch', '--show-current'])
    branch = String(result.stdout).trim()
  } catch (error) {
    reason = 'git branch failed: ' + messageOf(error)
  }
  return { branch, files, digest: digestOf(files), ...(reason === undefined ? {} : { reason }) }
}

/** The thrown value's message. */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Whether one changed path is inside the declared boundary.
 *
 * A boundary entry is a path (`src/a.ts`), a directory (`src/gateway`), or a
 * glob with `*` (`afa-parent/afa-svc-*`, the form the design doc uses). A
 * directory or glob entry also covers everything beneath it, which is what
 * "stay inside this area" has to mean for a file list.
 * @param path - workspace-relative changed path.
 * @param boundary - declared boundary entries.
 * @returns whether the path is inside.
 */
export function insideBoundary(path: string, boundary: readonly string[]): boolean {
  const target = path.replace(/^\.\//u, '')
  for (const raw of boundary) {
    const entry = raw.trim().replace(/^\.\//u, '').replace(/\/+$/u, '')
    if (entry === '') continue
    const pattern = entry
      .split('*')
      .map(part => part.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'))
      .join('[^/]*')
    const exact = new RegExp('^' + pattern + '$', 'u')
    const nested = new RegExp('^' + pattern + '/', 'u')
    if (exact.test(target) || nested.test(target)) return true
  }
  return false
}

/** One collect-time comparison against the dispatch-time baseline. */
export interface BoundaryDiff {
  /** Paths that are changed now and were NOT changed at dispatch time. */
  added: string[]
  /** Paths git no longer reports (reverted or committed by the child). */
  cleared: string[]
  /** Whether the check could run at all. */
  checked: boolean
  /** Why it could not run, or how it was limited. */
  note?: string
}

/**
 * Diff the live git state against the recorded baseline.
 * @param baseline - the dispatch-time path list (from the audit file).
 * @param current - the live git state.
 * @returns the added and cleared paths.
 */
export function diffAgainstBaseline(baseline: readonly string[], current: GitState): BoundaryDiff {
  if (current.reason !== undefined) return { added: [], cleared: [], checked: false, note: current.reason }
  const before = new Set(baseline)
  const after = new Set(current.files)
  return {
    added: current.files.filter(path => !before.has(path)),
    cleared: baseline.filter(path => !after.has(path)),
    checked: true,
  }
}
