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
import { readBossModel, readProduct, readStallMinutes, readSwitch } from './config.ts'
import { turnClosed, type BossGateway, type SessionEvent } from './gateway.ts'
import { readAuditFile, readLedgerSerialized, updateLedger, writeAuditFile, type CloseRecord, type SubtaskBaseline, type SubtaskRecord, type SubtaskState } from './ledger.ts'
import { buildTaskBook, buildTaskCore, sessionTitle } from './prompt.ts'
import { BOSS_TAG, parentTag, type BoardBridge, type ToolRegistryFace } from './board.ts'
import { diffAgainstBaseline, insideBoundary, readGitState, type GitState } from './git.ts'
import { judgeWorkspace, selectWorkspace, type WorkspaceJudgment } from './selection.ts'

/** Registered tool names, in registration order. */
export const BOSS_TOOL_NAMES = ['boss_dispatch', 'boss_status', 'boss_collect', 'boss_close'] as const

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
  return [buildDispatchTool(deps), buildStatusTool(deps), buildCollectTool(deps), buildCloseTool(deps)]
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

      const gateway = deps.gateway()
      const registration = await resolveRegistration(gateway, workspacePath)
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
      const replay = readSwitch(config, 'boardMirror') ? await readLedgerSerialized(deps.ledgerPath()) : undefined
      const knownTask = replay?.tasks?.[taskKey]
      if (readSwitch(config, 'boardMirror')) {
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
        if (child.ok) cardId = child.cardId
        else if (child.warning !== undefined) warnings.push(child.warning)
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

      return json({
        ok: true,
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
    async execute(args) {
      const wanted = typeof args.subtaskId === 'string' ? args.subtaskId.trim() : ''
      const ledger = await readLedgerSerialized(deps.ledgerPath())
      const ids = wanted === '' ? Object.keys(ledger.subtasks) : [wanted]
      if (wanted !== '' && ledger.subtasks[wanted] === undefined) {
        return refused('subtask-not-found', 'no subtask with id ' + wanted)
      }
      const stallMinutes = readStallMinutes(deps.config())
      const gateway = deps.gateway()
      const rows: Record<string, unknown>[] = []
      const refreshed: Array<{ id: string; state: SubtaskState; lastActivityAt: number }> = []
      for (const id of ids) {
        const record = ledger.subtasks[id]
        if (record === undefined) continue
        let lastOutput = ''
        let note: string | undefined
        let events: SessionEvent[] = []
        try {
          events = await gateway.recentEvents(record.sessionId)
          const text = await gateway.lastAssistantText(record.sessionId).catch(() => '')
          lastOutput = text.length <= OUTPUT_TAIL_CHARS ? text : text.slice(-OUTPUT_TAIL_CHARS)
        } catch (error) {
          note = 'session read failed: ' + messageOf(error)
        }
        const derived = deriveState(record, events, stallMinutes, Date.now())
        if (derived.state !== record.state || derived.lastActivityAt !== record.lastActivityAt) {
          refreshed.push({ id, state: derived.state, lastActivityAt: derived.lastActivityAt })
        }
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
            if (target === undefined) continue
            target.state = entry.state
            target.lastActivityAt = entry.lastActivityAt
          }
        })
      }
      return json({ ok: true, count: rows.length, subtasks: rows })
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
      const ledger = await readLedgerSerialized(deps.ledgerPath())
      const record = ledger.subtasks[subtaskId]
      if (record === undefined) return refused('subtask-not-found', 'no subtask with id ' + subtaskId)
      let text = ''
      try {
        text = await deps.gateway().lastAssistantText(record.sessionId)
      } catch (error) {
        return refused('session-read-failed', messageOf(error), { subtaskId, sessionId: record.sessionId })
      }
      const verification = await verifySubtask(deps, subtaskId, record)
      const report = parseReport(text)
      if (report === undefined) {
        const settled = await settleCard(deps, exec, subtaskId, record, 'failed', 'collected without a structured report')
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

      const hasReport = record.result !== undefined && Object.keys(record.result).length > 0
      const outcome: 'succeeded' | 'failed' = hasReport ? 'succeeded' : 'failed'
      const settled = await settleCard(deps, exec, subtaskId, record, outcome, hasReport ? 'closed by boss-agent after a structured report' : 'closed by boss-agent without a structured report')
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
        target.state = hasReport ? 'done' : 'failed'
        target.lastActivityAt = closed.at
        if (settled.settled) target.settled = { at: closed.at, outcome, ...(record.cardId === undefined ? {} : { cardId: record.cardId }) }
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
