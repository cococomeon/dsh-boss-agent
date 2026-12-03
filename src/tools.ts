/**
 * The three agent tools of the boss agent (M0).
 *
 * Deliberately thin: resolve a workspace, create a real session in it, pin the
 * task book, then read the child's own words back. Everything M1/M2 adds (task
 * board integration, an answer channel, cross-boundary diffs) stays out.
 *
 * @module dsh-boss-agent/tools
 */
import { stat } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import { readBossModel, readProduct, readStallMinutes, type BossAgentConfig, type ModelRoute } from './config.ts'
import { turnClosed, type BossGateway, type SessionEvent } from './gateway.ts'
import { updateLedger, readLedgerSerialized, type SubtaskRecord, type SubtaskState } from './ledger.ts'
import { buildTaskBook, sessionTitle } from './prompt.ts'

/** Registered tool names, in registration order. */
export const BOSS_TOOL_NAMES = ['boss_dispatch', 'boss_status', 'boss_collect'] as const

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
}

/** Tail length the status tool reports. */
const OUTPUT_TAIL_CHARS = 2000

/** Resolve the workspace one dispatch lands in: explicit path first, then the product's first configured workspace. */
async function resolveWorkspace(
  deps: BossToolDeps,
  product: string,
  explicit: string | undefined,
): Promise<{ path: string } | { error: Json }> {
  const fromConfig = readProduct(deps.config(), product)?.workspaces?.[0]
  const candidate = (explicit ?? '').trim() !== '' ? explicit!.trim() : fromConfig
  if (candidate === undefined || candidate.trim() === '') {
    return { error: refused('workspace-unresolved', 'no workspace: pass workspacePath, or configure products.' + product + '.workspaces') }
  }
  if (!isAbsolute(candidate)) {
    return { error: refused('workspace-not-absolute', 'workspacePath must be absolute: ' + candidate) }
  }
  try {
    const info = await stat(candidate)
    if (!info.isDirectory()) return { error: refused('workspace-not-directory', candidate + ' is not a directory') }
  } catch {
    return { error: refused('workspace-missing', candidate + ' does not exist') }
  }
  return { path: candidate }
}

/** Route precedence: the call's own pin, then the product's, then the boss default. */
function resolveRoute(deps: BossToolDeps, product: string, pinned: ModelRoute | undefined): ModelRoute | undefined {
  if (pinned !== undefined) return pinned
  const configured = readProduct(deps.config(), product)?.model
  return configured ?? readBossModel(deps.config())
}

/** Build one subtask record. */
function newSubtask(input: {
  product: string
  goal: string
  workspacePath: string
  workspaceId: string
  branch: string
  sessionId: string
  prompt: string
  now: number
}): SubtaskRecord {
  return {
    product: input.product,
    goal: input.goal,
    workspacePath: input.workspacePath,
    workspaceId: input.workspaceId,
    branch: input.branch,
    sessionId: input.sessionId,
    state: 'running',
    createdAt: input.now,
    lastActivityAt: input.now,
    baseline: { branch: input.branch, dirtyFiles: 0 },
    result: {},
    prompt: input.prompt,
  }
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
  const blocks = [...text.matchAll(/```(?:json)?\s*\n([\s\S]*?)```/gu)]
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
 * The lookup is a read of the LIVE registry through the gateway
 * (`workspace/follow`'s baseline frame, the same read the GUI makes), so it
 * creates no Workspace, touches no storage file, and cannot race a concurrent
 * registry mutation the way parsing `~/.dsh/storages/workspace.json` would.
 *
 * A directory that is not registered is NOT an error: the dispatch still runs
 * (with `cwd`), but the Session cannot be accounted to a Workspace, so the
 * caller is told exactly that through `warning` instead of a silent success.
 * @param gateway - the live session/workspace client.
 * @param workspacePath - absolute target directory.
 * @returns the Workspace id when the directory is registered, plus the warning
 *   to report when it is not (or when the registry could not be read).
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

/** Build every boss tool bound to one plugin instance. */
export function buildBossTools(deps: BossToolDeps): ToolDefinition[] {
  return [buildDispatchTool(deps), buildStatusTool(deps), buildCollectTool(deps)]
}

function buildDispatchTool(deps: BossToolDeps): ToolDefinition {
  return defineTool({
    name: 'boss_dispatch',
    description: [
      'Dispatch a subtask into ANOTHER workspace by creating a real DSH session in it (M0: a new session per dispatch).',
      'Resolves the workspace from an explicit workspacePath, else from the plugin config products.<product>.workspaces[0]; reverse-resolves that directory to a REGISTERED DSH Workspace and creates the session inside it, so the session appears in the GUI workspace list.',
      'Creates the session, renames it to "[boss] <product>:<goal>", and queues a self-contained 7-section task book.',
      'A directory that is not a registered Workspace still dispatches (with cwd) but comes back with a warning and an empty workspaceId — it is NOT silently treated as registered.',
      'Returns { subtaskId, sessionId, workspaceId, workspacePath, branch, warning? }. Read progress with boss_status and the structured report with boss_collect.',
      'The child session sees only the task book — never this conversation — so the goal must be self-contained.',
    ].join(' '),
    parameters: {
      product: { type: 'string', required: true, description: 'Product (or topic) key, used for config lookup and the session title.' },
      goal: { type: 'string', required: true, description: 'The task, written as a self-contained instruction for the child session.' },
      boundary: {
        type: 'array',
        items: { type: 'string' },
        description: 'Files or areas the child must stay inside. Omitted: only what the task needs.',
      },
      acceptance: {
        type: 'array',
        items: { type: 'string' },
        description: 'How the child proves the work is done. Omitted: build/tests pass with evidence.',
      },
      workspacePath: { type: 'string', description: 'Absolute workspace path. Omitted: the first workspace configured for the product.' },
      branch: { type: 'string', description: 'Branch already decided for this task. Omitted: the branch the workspace is already on.' },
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
    async execute(args) {
      const product = String(args.product ?? '').trim()
      const goal = String(args.goal ?? '').trim()
      if (product === '') return refused('invalid-argument', 'product must not be empty')
      if (goal === '') return refused('invalid-argument', 'goal must not be empty')
      const resolved = await resolveWorkspace(deps, product, typeof args.workspacePath === 'string' ? args.workspacePath : undefined)
      if ('error' in resolved) return resolved.error
      const workspacePath = resolved.path
      const branch = typeof args.branch === 'string' ? args.branch.trim() : ''
      const pinned = args.model === undefined ? undefined : { provider: String(args.model.provider), model: String(args.model.model) }
      const route = resolveRoute(deps, product, pinned)

      const gateway = deps.gateway()
      const prompt = buildTaskBook({
        product,
        goal,
        workspacePath,
        ...(branch === '' ? {} : { branch }),
        ...(args.boundary === undefined ? {} : { boundary: args.boundary }),
        ...(args.acceptance === undefined ? {} : { acceptance: args.acceptance }),
      })
      const subtaskId = 'sub-' + crypto.randomUUID()
      const now = Date.now()

      // The registration decision: a registered Workspace is reached by id, which
      // is the form that accounts the new Session to it (and therefore lists it
      // in the GUI's workspace tree). An unregistered directory still dispatches,
      // with cwd, but says so out loud.
      const registration = await resolveRegistration(gateway, workspacePath)
      const warnings: string[] = registration.warning === undefined ? [] : [registration.warning]

      let sessionId: string
      let workspaceId = registration.workspaceId
      try {
        sessionId = workspaceId === undefined
          ? await gateway.createSession({ cwd: workspacePath })
          : await gateway.createSession({ workspaceId })
      } catch (error) {
        if (workspaceId === undefined) {
          return refused('session-create-failed', messageOf(error), { workspacePath })
        }
        // The registry named a Workspace the session controller would not take.
        // Fall back to cwd rather than losing the dispatch, and keep the reason.
        warnings.push('workspace-attach-failed: session/create with workspaceId ' + workspaceId + ' failed (' + messageOf(error) + '); created with cwd instead, so the session is NOT listed under a workspace.')
        const lost = workspaceId
        workspaceId = undefined
        try {
          sessionId = await gateway.createSession({ cwd: workspacePath })
        } catch (retryError) {
          return refused('session-create-failed', messageOf(retryError), { workspacePath, workspaceId: lost })
        }
      }
      await gateway.renameSession(sessionId, sessionTitle(product, goal)).catch(() => undefined)

      const record = newSubtask({
        product,
        goal,
        workspacePath,
        workspaceId: workspaceId ?? '',
        branch,
        sessionId,
        prompt,
        now,
      })
      await updateLedger(deps.ledgerPath(), ledger => {
        ledger.subtasks[subtaskId] = record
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
        return refused('prompt-failed', reason, { subtaskId, sessionId, workspacePath, workspaceId: workspaceId ?? '' })
      }

      return json({
        ok: true,
        subtaskId,
        sessionId,
        workspaceId: workspaceId ?? '',
        workspacePath,
        branch,
        ...(route === undefined ? {} : { model: route }),
        ...(warnings.length === 0 ? {} : { warning: warnings.join(' | ') }),
        note: 'The child session runs asynchronously. Read it with boss_status, and its structured report with boss_collect.',
      })
    },
  })
}

function buildStatusTool(deps: BossToolDeps): ToolDefinition {
  return defineTool({
    name: 'boss_status',
    description: [
      'Report every dispatched subtask, or one of them, with its state and the tail of its LATEST output (about 2000 characters) read from the child session history.',
      'The state is refreshed from the child session on every call: a closed turn moves a running subtask to done, and a running subtask whose newest event is older than stallMinutes moves to stalled.',
      'Read-only apart from that state refresh. Use boss_collect for the structured report.',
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
        rows.push({
          ...subtaskView(id, record),
          state: derived.state,
          lastActivityAt: derived.lastActivityAt,
          lastOutput,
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
      'The block must carry summary, changedFiles[], commands[{cmd,exit,tail}], evidence[], artifacts[], branch and open[].',
      'Returns { state:"failed", reason:"no structured report" } when that last reply carries no parseable JSON block — read its raw words with boss_status instead.',
    ].join(' '),
    parameters: {
      subtaskId: { type: 'string', required: true, description: 'The subtask to collect, as returned by boss_dispatch.' },
    },
    output: {
      schema: { type: 'json' },
      render: renderJson,
    },
    async execute(args) {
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
      const report = parseReport(text)
      if (report === undefined) {
        return json({ state: 'failed', reason: 'no structured report', subtaskId, sessionId: record.sessionId })
      }
      await updateLedger(deps.ledgerPath(), current => {
        const target = current.subtasks[subtaskId]
        if (target === undefined) return
        target.result = report
        target.state = 'done'
        target.lastActivityAt = Date.now()
      })
      return json({ state: 'done', subtaskId, sessionId: record.sessionId, report })
    },
  })
}
