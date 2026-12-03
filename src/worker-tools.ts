/**
 * The two tools a `boss-worker` session gets from this package.
 *
 * They are registered from the PRESET's own scope (see presets.ts), which is what
 * makes them worker-only: a scope-local registration is visible to the sessions
 * that join that preset and to nobody else, so the boss session never sees
 * `boss_report` and no third session can report into a subtask it does not own.
 * The four `boss_*` host tools stay registered globally (M1) and are masked out
 * of worker sessions by `lib/preset-worker.js`; together that gives the worker
 * surface exactly `boss_report` + `boss_ask_parent`.
 *
 * Which subtask a call belongs to is derived from the CALLING SESSION, never from
 * an argument: a worker cannot report into somebody else's subtask by naming it.
 *
 * @module dsh-boss-agent/worker-tools
 */
import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { BoardBridge } from './board.ts'
import type { BossGateway } from './gateway.ts'
import { readLedgerSerialized, updateLedger } from './ledger.ts'
import { newQuestion, subtaskBySession } from './questions.ts'
import { appendAudit } from './audit.ts'

/** Plugin name (the loader row's module identity). */
export const name = '@linxin666/dsh-boss-agent/worker-tools'

/** The tools registry is injected so a late registry still gets the tools. */
export const inject = ['tools']

/** Tool names this row registers, in registration order. */
export const WORKER_TOOL_NAMES = ['boss_report', 'boss_ask_parent'] as const

/** The host face the plugin row publishes under `bossAgent`. */
export interface BossAgentHostFace {
  gateway(): BossGateway
  ledgerPath: string
  /**
   * The board bridge. The host row publishes the instance itself, but a getter is
   * accepted too: the two shapes are one word apart and reading the wrong one was
   * a live defect (`resolved.host.board is not a function`) that turned every
   * boss_report into a throw after its ledger write.
   */
  board: BoardBridge | (() => BoardBridge)
  /** Absolute audit directory; omitted when the host row did not publish one. */
  auditDir?: string
}

/** Resolve the board bridge whichever way the host published it. */
function boardOf(host: BossAgentHostFace): BoardBridge {
  return typeof host.board === 'function' ? (host.board as () => BoardBridge)() : host.board
}

/** The slice of the plugin context this row touches. */
interface WorkerContext {
  get(name: string): unknown
  inject?(names: readonly string[], callback: (scoped: unknown) => unknown): unknown
}

/** Unconstrained JSON the tools return. */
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

/** The calling session id, the only identity a worker tool trusts. */
export function callingSessionId(exec: unknown): string {
  const agent = (exec as { agent?: { id?: unknown; session?: { id?: unknown; header?: { id?: unknown } } } } | undefined)?.agent
  const id = agent?.session?.id ?? agent?.session?.header?.id ?? agent?.id
  return typeof id === 'string' ? id : ''
}

/** Read one service without asserting its presence. */
function service<T>(ctx: WorkerContext, serviceName: string): T | undefined {
  try {
    const value = ctx.get(serviceName)
    return value === undefined ? undefined : value as T
  } catch {
    return undefined
  }
}

/** The tool registry face this row registers into. */
interface ToolRegistryFace {
  register(definition: unknown): () => void
}

/** Everything the two worker tools need from the host row. */
export interface WorkerToolDeps {
  /** Resolved per call: the host row may mount after this one. */
  host(): BossAgentHostFace | undefined
}

/** Keep only non-empty strings. */
function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? (value as unknown[]).filter((item): item is string => typeof item === 'string' && item.trim() !== '').map(item => item.trim())
    : []
}

/** Build the two tools bound to one deps object. */
export function buildWorkerTools(deps: WorkerToolDeps): ToolDefinition[] {
  return [buildReportTool(deps), buildAskTool(deps)]
}

/** Resolve the host face and the calling subtask in one step. */
async function resolveCall(
  deps: WorkerToolDeps,
  exec: unknown,
): Promise<
  | { ok: true; host: BossAgentHostFace; sessionId: string; subtaskId: string }
  | { ok: false; value: Json; sessionId: string }
> {
  const sessionId = callingSessionId(exec)
  if (sessionId === '') {
    return { ok: false, sessionId, value: refused('session-not-identified', 'this tool must run inside a worker session; no session id was available') }
  }
  const host = deps.host()
  if (host === undefined || typeof host.gateway !== 'function' || typeof host.ledgerPath !== 'string') {
    return { ok: false, sessionId, value: refused('host-unavailable', 'the dsh-boss-agent host row is not mounted in this deployment, so the subtask cannot be reached') }
  }
  const ledger = await readLedgerSerialized(host.ledgerPath)
  const found = subtaskBySession(ledger, sessionId)
  if (found === undefined) {
    return {
      ok: false,
      sessionId,
      value: refused('subtask-not-found', 'session ' + sessionId + ' is not a boss subtask in ' + host.ledgerPath + '; this tool only serves sessions the boss dispatched'),
    }
  }
  if (found.record.yielded !== undefined) {
    return {
      ok: false,
      sessionId,
      value: refused('yielded', 'subtask ' + found.subtaskId + ' was taken over by ' + found.record.yielded.by + ' at ' + new Date(found.record.yielded.at).toISOString() + ', so the boss agent no longer accepts reports for it', { subtaskId: found.subtaskId }),
    }
  }
  return { ok: true, host, sessionId, subtaskId: found.subtaskId }
}

function buildReportTool(deps: WorkerToolDeps): ToolDefinition {
  return defineTool({
    name: 'boss_report',
    description: [
      'Hand the structured result of this subtask back to the boss agent and finish.',
      'Call it once, as the last thing you do. It writes the report into the boss ledger and marks the subtask done — there is no separate "submit" step and no need to paste the JSON into your reply (a fenced JSON block in the last reply is still accepted as a fallback).',
      'Fields: summary (required), changedFiles[], commands[{cmd,exit,tail}], evidence[], artifacts[], branch, open[]. Missing fields are stored as empty lists.',
      'A refusal (ok:false) means your subtask is unknown or was taken over; the reason names which.',
    ].join(' '),
    parameters: {
      summary: { type: 'string', required: true, description: 'One sentence: what was done, and how it turned out.' },
      changedFiles: { type: 'array', items: { type: 'string' }, description: 'Workspace-relative paths you changed.' },
      commands: {
        type: 'array',
        description: 'Commands you actually ran, with exit code and the output tail.',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            cmd: { type: 'string', required: true, description: 'The command.' },
            exit: { type: 'integer', description: 'Exit code.' },
            tail: { type: 'string', description: 'Last lines of output.' },
          },
        },
      },
      evidence: { type: 'array', items: { type: 'string' }, description: 'Checkable evidence: test names, log lines, artifact paths.' },
      artifacts: { type: 'array', items: { type: 'string' }, description: 'Absolute paths of products or reports.' },
      branch: { type: 'string', description: 'The branch you are on.' },
      open: { type: 'array', items: { type: 'string' }, description: 'Unfinished items, risks, or decisions the boss must make.' },
    },
    output: { schema: { type: 'json' }, render: renderJson },
    async execute(args, exec) {
      const summary = String(args.summary ?? '').trim()
      if (summary === '') return refused('invalid-argument', 'summary must not be empty')
      const resolved = await resolveCall(deps, exec)
      if (!resolved.ok) return resolved.value
      const report: Record<string, unknown> = {
        summary,
        changedFiles: stringList(args.changedFiles),
        commands: Array.isArray(args.commands)
          ? (args.commands as unknown[]).map(item => {
            const entry = (item ?? {}) as Record<string, unknown>
            return {
              cmd: String(entry.cmd ?? ''),
              ...(typeof entry.exit === 'number' ? { exit: entry.exit } : {}),
              ...(typeof entry.tail === 'string' ? { tail: entry.tail } : {}),
            }
          })
          : [],
        evidence: stringList(args.evidence),
        artifacts: stringList(args.artifacts),
        branch: typeof args.branch === 'string' ? args.branch.trim() : '',
        open: stringList(args.open),
      }
      const now = Date.now()
      let cardId: string | undefined
      await updateLedger(resolved.host.ledgerPath, ledger => {
        const target = ledger.subtasks[resolved.subtaskId]
        if (target === undefined) return
        target.result = report
        target.reportChannel = 'boss_report'
        target.state = 'done'
        target.lastActivityAt = now
        cardId = target.cardId
      })
      let cardSettled = false
      let boardWarning: string | undefined
      if (cardId !== undefined && cardId !== '') {
        // The report is already durable in the ledger; a board failure must not
        // turn a delivered report into an error the worker has to work around.
        try {
          const write = await boardOf(resolved.host).recordOutcome(exec, cardId, 'succeeded', summary.slice(0, 400))
          cardSettled = write.ok
          if (!write.ok) boardWarning = write.warning
          if (write.ok) {
            // Record that the card is settled, or boss_collect settles it a second
            // time and the board keeps TWO execution records for one subtask.
            await updateLedger(resolved.host.ledgerPath, ledger => {
              const target = ledger.subtasks[resolved.subtaskId]
              if (target === undefined) return
              target.settled = { at: Date.now(), outcome: 'succeeded', cardId }
            })
          }
        } catch (error) {
          boardWarning = 'board-settle-failed: ' + messageOf(error) + ' (the report itself is stored)'
        }
      }
      if (resolved.host.auditDir !== undefined) {
        void appendAudit(resolved.host.auditDir, 'report', {
          subtaskId: resolved.subtaskId,
          ...(cardId === undefined ? {} : { cardId }),
          sessionId: resolved.sessionId,
          actor: 'boss-worker',
          detail: { summary, cardSettled, reportChannel: 'boss_report' },
        })
      }
      return json({
        ok: true,
        subtaskId: resolved.subtaskId,
        state: 'done',
        cardSettled,
        ...(boardWarning === undefined ? {} : { boardWarning }),
        note: 'The boss agent reads this report with boss_collect or boss_summary.',
      })
    },
  })
}

function buildAskTool(deps: WorkerToolDeps): ToolDefinition {
  return defineTool({
    name: 'boss_ask_parent',
    description: [
      'Ask the boss agent a question when the task book does not settle a decision you cannot make yourself.',
      'DO NOT ask the user directly — you have no channel to them. This tool parks your subtask in waiting_answer, records the question, and returns immediately: your turn is NOT blocked, so finish what you can and report when done.',
      'The boss answers with boss_answer and the answer arrives in this session as a normal message; continue from there.',
      'Give one focused question, and options[] when the choice is enumerable — the boss batches every open question and asks the human once.',
    ].join(' '),
    parameters: {
      question: { type: 'string', required: true, description: 'The single decision you need answered.' },
      options: { type: 'array', items: { type: 'string' }, description: 'Enumerated choices, when the answer is one of them.' },
      context: { type: 'string', description: 'What you already know and what you tried, so the boss can answer without re-reading your work.' },
    },
    output: { schema: { type: 'json' }, render: renderJson },
    async execute(args, exec) {
      const text = String(args.question ?? '').trim()
      if (text === '') return refused('invalid-argument', 'question must not be empty')
      const resolved = await resolveCall(deps, exec)
      if (!resolved.ok) return resolved.value
      const now = Date.now()
      const question = newQuestion({
        text,
        ...(stringList(args.options).length === 0 ? {} : { options: stringList(args.options) }),
        ...(typeof args.context === 'string' ? { context: args.context } : {}),
        now,
      })
      try {
        await updateLedger(resolved.host.ledgerPath, ledger => {
          const target = ledger.subtasks[resolved.subtaskId]
          if (target === undefined) return
          target.questions = [...(target.questions ?? []), question]
          target.state = 'waiting_answer'
          target.lastActivityAt = now
        })
      } catch (error) {
        // A question that never reached the ledger would be lost silently, and
        // this worker has no other channel to the outside world. Deliver it into
        // its own session instead, so it survives in the transcript.
        const reason = messageOf(error)
        await resolved.host.gateway().prompt(
          resolved.sessionId,
          '【dsh-boss-agent】问题登记失败（' + reason + '），所以它不会出现在 boss 的 inbox 里。' +
          '请把它写进回报的 open 字段，或重新调用 boss_ask_parent。问题原文：\n' + text,
        ).catch(() => undefined)
        return refused('ledger-write-failed', reason, { question: text, deliveredAsMessage: true })
      }
      if (resolved.host.auditDir !== undefined) {
        void appendAudit(resolved.host.auditDir, 'ask', {
          subtaskId: resolved.subtaskId,
          sessionId: resolved.sessionId,
          actor: 'boss-worker',
          detail: { questionId: question.id, question: text, options: question.options, context: question.context },
        })
      }
      return json({
        ok: true,
        subtaskId: resolved.subtaskId,
        questionId: question.id,
        state: 'waiting_answer',
        note: 'Recorded. The boss sees it in boss_inbox; keep working or report — this turn is not blocked.',
      })
    },
  })
}

/**
 * Mount the worker tools.
 * @param ctx - the worker preset's standing scope context.
 */
export function apply(ctx: WorkerContext): void {
  const deps: WorkerToolDeps = { host: () => service<BossAgentHostFace>(ctx, 'bossAgent') }
  const tools = buildWorkerTools(deps)
  const register = (registry: ToolRegistryFace | undefined): void => {
    if (registry === undefined || typeof registry.register !== 'function') return
    for (const definition of tools) registry.register(definition)
  }
  const status = service<ToolRegistryFace>(ctx, 'tools')
  if (status !== undefined) {
    register(status)
    return
  }
  // The registry may still be mounting; follow it once it appears.
  const inject = (ctx as { inject?: unknown }).inject
  if (typeof inject === 'function') {
    ;(ctx as { inject(names: readonly string[], callback: (scoped: unknown) => unknown): unknown }).inject(['tools'], scoped => {
      register(service<ToolRegistryFace>((scoped ?? ctx) as WorkerContext, 'tools'))
      return () => undefined
    })
  }
}
