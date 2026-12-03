/**
 * Read-only liveness audit for a REAL boss task.
 *
 * This exists because a fix that starts writing state must be audited against the
 * data that motivated it, and the audit has to be believable: it runs the SAME
 * {@link judgeLiveness} matrix the watchdog runs, over a COPY of the real ledger and
 * a COPY of the real sessions, and it writes nothing at all — no ledger, no card, no
 * audit line. Only the verdicts are printed.
 *
 * BOSS_AUDIT_TASKKEY selects the task (default: the reported one).
 */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

export const name = 'boss-agent-m4-audit-guess'
export const inject = ['typertGateway', 'connection']

const TASKKEY = process.env.BOSS_AUDIT_TASKKEY ?? 'bt-20261203-wzlb-vuln'
const HOME = process.env.DSH_HOME ?? process.cwd()
const STORE = process.env.DSH_BOSS_AGENT_HOME ?? join(HOME, 'boss-agent')
const STALL_MINUTES = Number(process.env.BOSS_AUDIT_STALL ?? 15)
const WAITING_MINUTES = Number(process.env.BOSS_AUDIT_WAITING ?? 30)
/**
 * Optional `{"<subtaskIdPrefix>": "<state>"}` replay: pretend the subtask is still in
 * the state it was REPORTED in (before somebody collected or closed it) and see what
 * today's matrix would decide. Applied to an in-memory copy only — nothing is written.
 */
const FORCE = (() => {
  const raw = process.env.BOSS_AUDIT_FORCE_STATE ?? ''
  if (raw === '') return undefined
  try {
    return JSON.parse(raw)
  } catch {
    return undefined
  }
})()

/** The record as the user reported it (copy, never the ledger). */
function asReported(record, id) {
  if (FORCE === undefined) return undefined
  const prefix = Object.keys(FORCE).find(key => id.startsWith(key))
  if (prefix === undefined) return undefined
  const copy = { ...record, state: FORCE[prefix] }
  delete copy.closed
  delete copy.settled
  copy.result = {}
  return copy
}

export async function apply(ctx) {
  const errors = []
  // This row activates before the session controller is mounted; asking too early
  // comes back as "sessionController is unavailable" and would fake a probe-unknown
  // verdict for every session.
  {
    const deadline = Date.now() + 90000
    while (Date.now() < deadline) {
      try {
        if (ctx.get('sessionController') !== undefined) break
      } catch {
        // Not mounted yet.
      }
      await new Promise(resolve => setTimeout(resolve, 500))
    }
  }
  let outcome = { taskKey: TASKKEY, stallMinutes: STALL_MINUTES, waitingMinutes: WAITING_MINUTES, rows: [] }
  try {
    const [{ judgeLiveness, probeSession, replyHasReport }, { BossGateway }] = await Promise.all([
      import('../lib/index.js'),
      import('../lib/gateway.js'),
    ])
    const ledger = JSON.parse(await readFile(join(STORE, 'ledger.json'), 'utf8'))
    const gateway = new BossGateway(ctx.typertGateway, ctx.connection.createPeer({ principal: { kind: 'owner' } }))
    const now = Date.now()
    const ids = Object.entries(ledger.subtasks ?? {})
      .filter(([, record]) => record !== undefined && (TASKKEY === '' || record.taskKey === TASKKEY))
      .map(([id]) => id)
    for (const id of ids) {
      const record = ledger.subtasks[id]
      const probe = await probeSession(gateway, record.sessionId)
      let lastReplyHasReport = false
      let lastReplyTail = ''
      if (probe.kind === 'ok' && Object.keys(record.result ?? {}).length === 0) {
        const text = await gateway.lastAssistantText(record.sessionId).catch(() => '')
        lastReplyTail = text.slice(-120)
        lastReplyHasReport = replyHasReport(text)
      }
      const verdict = judgeLiveness({ record, probe, lastReplyHasReport, now, stallMinutes: STALL_MINUTES, waitingMinutes: WAITING_MINUTES })
      const replay = asReported(record, id)
      const replayVerdict = replay === undefined
        ? undefined
        : judgeLiveness({ record: replay, probe, lastReplyHasReport, now, stallMinutes: STALL_MINUTES, waitingMinutes: WAITING_MINUTES })
      const openQuestion = (record.questions ?? []).find(question => question.state === 'open')
      outcome.rows.push({
        subtaskId: id,
        product: record.product,
        stateNow: record.state,
        probeKind: probe.kind,
        probeEvents: probe.kind === 'ok' ? probe.events.length : null,
        probeReason: probe.kind === 'ok' ? null : probe.reason,
        openQuestions: (record.questions ?? []).filter(question => question.state === 'open').length,
        hasResult: Object.keys(record.result ?? {}).length > 0,
        lastReplyHasReport,
        lastReplyTail,
        wouldBecome: verdict.state,
        changed: verdict.changed,
        basis: verdict.basis,
        reason: verdict.reason ?? null,
        idleMinutes: Math.round((now - record.lastActivityAt) / 6000) / 10,
        oldestOpenQuestionMinutes: openQuestion === undefined ? null : Math.round((now - openQuestion.askedAt) / 6000) / 10,
        ...(replayVerdict === undefined
          ? {}
          : {
              asReported: {
                stateAtReport: replay.state,
                wouldBecome: replayVerdict.state,
                basis: replayVerdict.basis,
                reason: replayVerdict.reason ?? null,
              },
            }),
      })
    }
  } catch (error) {
    errors.push(error instanceof Error ? error.name + ': ' + error.message : String(error))
  }
  outcome.errors = errors
  process.stdout.write('[audit] JUDGEMENT ' + JSON.stringify(outcome) + '\n')
  setTimeout(() => process.exit(errors.length === 0 ? 0 : 11), 200)
}
