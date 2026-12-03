/**
 * Which workspace a dispatch lands in.
 *
 * M0 took `products.<p>.workspaces[0]` unconditionally. M1 walks the list and
 * takes the first candidate that exists AND is not occupied by another session —
 * the occupancy half is judged by the workspace guard's own tool
 * (`workspace_guard_check`), so the four-element verdict ("registered", "the
 * directory is live", "nobody else holds it", "cleanliness") is read from one
 * authority instead of being re-derived here.
 *
 * Cleanliness is deliberately NOT part of "usable": every product workspace on
 * this machine carries hundreds of uncommitted paths, and treating that as
 * unusable would block every dispatch. The guard answers `ok:false` for a dirty
 * workspace, which is exactly why its `ok` is not the field this module reads.
 *
 * @module dsh-boss-agent/selection
 */
import { stat } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import type { ToolRegistryFace } from './board.ts'
import { canonicalPath } from './gateway.ts'

/** One candidate's judgment. */
export interface WorkspaceJudgment {
  path: string
  exists: boolean
  /** Whether the directory is a registered DSH Workspace. */
  registered: boolean
  workspaceId?: string
  occupied: boolean
  /** The session holding it, when the guard named one. */
  owner?: string | null
  /** Whether this candidate may be dispatched into. */
  usable: boolean
  /** Why it is unusable, in words a caller can act on. */
  reason?: string
  /** Which authority answered: the guard, or the existence check alone. */
  judgedBy: 'guard' | 'existence'
}

/** Wire the guard's report into one judgment. */
function fromGuard(path: string, report: unknown): WorkspaceJudgment {
  const record = (report ?? {}) as Record<string, unknown>
  const workspace = (record.workspace ?? {}) as Record<string, unknown>
  // The guard answers `workspace-not-found` for a directory it does not know, and
  // carries no workspace object in that answer. Treating that as "free" would
  // claim an occupancy check that never happened, so it degrades to the
  // existence-only verdict instead (the dispatch reports the registration gap).
  if (Object.keys(workspace).length === 0) {
    return {
      path,
      exists: true,
      registered: false,
      occupied: false,
      usable: true,
      judgedBy: 'existence',
      reason: 'workspace-not-registered: ' + path + ' is not a registered DSH Workspace, so occupancy could not be judged and was NOT checked',
    }
  }
  const occupied = workspace.occupied === true
  const owner = typeof workspace.owner === 'string' ? workspace.owner : null
  const status = typeof workspace.status === 'string' ? workspace.status : ''
  const workspaceId = typeof workspace.workspaceId === 'string' && workspace.workspaceId !== '' ? workspace.workspaceId : undefined
  const live = status === '' || status === 'live' || status === 'ok'
  // The guard reports an OWNER ROLE ('other' | 'self' | 'none'), not always a
  // session id, so the sentence has to work for both shapes.
  const holder = owner === null || owner === 'none'
    ? 'another session'
    : owner === 'self'
      ? 'this session'
      : owner === 'other'
        ? 'another session'
        : owner
  const reason = !live
    ? 'workspace-not-live: the guard reports status "' + status + '" for ' + path
    : occupied
      ? 'workspace-occupied: ' + path + ' is held by ' + holder
      : undefined
  return {
    path,
    exists: live,
    registered: workspaceId !== undefined,
    ...(workspaceId === undefined ? {} : { workspaceId }),
    occupied,
    owner,
    usable: live && !occupied,
    ...(reason === undefined ? {} : { reason }),
    judgedBy: 'guard',
  }
}

/** Judge one candidate directory. */
export async function judgeWorkspace(input: {
  path: string
  guardEnabled: boolean
  tools(): ToolRegistryFace | undefined
  exec: unknown
}): Promise<WorkspaceJudgment> {
  const path = input.path
  if (!isAbsolute(path)) {
    return { path, exists: false, registered: false, occupied: false, usable: false, reason: 'workspace-not-absolute: ' + path, judgedBy: 'existence' }
  }
  let exists = false
  try {
    exists = (await stat(path)).isDirectory()
  } catch {
    exists = false
  }
  if (!exists) {
    return { path, exists: false, registered: false, occupied: false, usable: false, reason: 'workspace-missing: ' + path + ' does not exist', judgedBy: 'existence' }
  }
  if (!input.guardEnabled) {
    return { path, exists: true, registered: true, occupied: false, usable: true, judgedBy: 'existence', reason: undefined }
  }
  let check: { execute(args: unknown, exec: unknown): Promise<unknown> } | undefined
  try {
    check = input.tools()?.get('workspace_guard_check') as { execute(args: unknown, exec: unknown): Promise<unknown> } | undefined
  } catch {
    check = undefined
  }
  if (check === undefined || typeof check.execute !== 'function') {
    // Degrading to an existence-only judgment is allowed, but it must be visible:
    // the caller reports it as a warning so nobody believes occupancy was checked.
    return {
      path,
      exists: true,
      registered: true,
      occupied: false,
      usable: true,
      judgedBy: 'existence',
      reason: 'guard-unavailable: workspace_guard_check is not registered here, so occupancy was NOT checked for ' + path,
    }
  }
  try {
    // The guard matches its registry by canonical path, and this platform's
    // /tmp is a symlink to /private/tmp: judging by the caller's spelling would
    // report "workspace-not-found" for a workspace that exists.
    const report = await check.execute({ path: await canonicalPath(path) }, input.exec)
    return fromGuard(path, report)
  } catch (error) {
    return {
      path,
      exists: true,
      registered: true,
      occupied: false,
      usable: true,
      judgedBy: 'existence',
      reason: 'guard-failed: workspace_guard_check threw (' + messageOf(error) + '), so occupancy was NOT checked for ' + path,
    }
  }
}

/** The outcome of choosing a workspace. */
export type Selection =
  | { ok: true; path: string; judgment: WorkspaceJudgment; judgments: WorkspaceJudgment[] }
  | { ok: false; reason: string; judgments: WorkspaceJudgment[] }

/**
 * Choose the dispatch target.
 *
 * An explicit `workspacePath` is judged alone and refused when unusable — a
 * caller that named a directory asked for THAT directory, so falling back to
 * another one would be a silent substitution.
 * @param input - candidates, optional explicit path, and the judge.
 * @returns the chosen path plus every judgment, so a refusal can name each reason.
 */
export async function selectWorkspace(input: {
  candidates: readonly string[]
  explicit?: string
  judge(path: string): Promise<WorkspaceJudgment>
}): Promise<Selection> {
  const explicit = (input.explicit ?? '').trim()
  if (explicit !== '') {
    const judgment = await input.judge(explicit)
    return judgment.usable
      ? { ok: true, path: explicit, judgment, judgments: [judgment] }
      : { ok: false, reason: judgment.reason ?? 'workspace-unusable: ' + explicit, judgments: [judgment] }
  }
  const judgments: WorkspaceJudgment[] = []
  for (const candidate of input.candidates) {
    const judgment = await input.judge(candidate)
    judgments.push(judgment)
    if (judgment.usable) return { ok: true, path: candidate, judgment, judgments }
  }
  const detail = judgments.map(item => item.reason ?? item.path).join(' | ')
  return {
    ok: false,
    reason: judgments.length === 0
      ? 'no candidate workspaces are configured for this product'
      : 'every candidate workspace is unusable: ' + detail,
    judgments,
  }
}

/** The thrown value's message. */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
