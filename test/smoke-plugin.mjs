/**
 * M0 capability smoke, run inside a SEPARATE dsh process:
 *   dsh --profile web --patch test/boss-m0-smoke.yml --port 0 --no-open
 *
 * Phase A proves the channel: create a real session at another directory, rename
 * it, prompt it, read the answer back — through lib/gateway.js.
 *
 * Phase B proves the delivered plugin end to end against a REGISTERED Workspace:
 * boss_dispatch creates the session inside that workspace (workspaceId form), and
 * the workspace registry on disk really lists the new session.
 *
 * Phase C proves the degrade path: an unregistered directory still dispatches, but
 * comes back with a warning and an empty workspaceId, and registers nothing.
 *
 * Phase D proves nothing regressed: boss_status reaches done, boss_collect parses
 * the structured report.
 *
 * Prints one JSON report and exits. The live web server is never touched.
 */
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { BossGateway } from '../lib/gateway.js'

export const name = 'boss-agent-smoke'
export const inject = ['typertGateway', 'connection', 'tools']

const SANDBOX = process.env.BOSS_SMOKE_SANDBOX ?? '/tmp/boss-m0-sandbox'
const REGISTERED = process.env.BOSS_SMOKE_REGISTERED ?? '/Users/lee/Documents/deepseek-harness/default-workspace'
const UNREGISTERED = process.env.BOSS_SMOKE_UNREGISTERED ?? '/tmp/boss-m0-unregistered'
const STORE = process.env.BOSS_SMOKE_STORE ?? homedir() + '/.dsh/storages/workspace.json'
const WAIT_MS = Number(process.env.BOSS_SMOKE_WAIT_MS ?? 180000)

function errorText(error) {
  return error instanceof Error ? (error.name + ': ' + error.message) : String(error)
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

async function withRetry(operation, attempts = 20) {
  let last
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      return await operation()
    } catch (error) {
      last = error
      const code = String(error?.code ?? '')
      if (!code.includes('service-unavailable') && !code.includes('method-unavailable')) throw error
      await sleep(500)
    }
  }
  throw last
}

/** Read the on-disk workspace registry (the file the GUI's workspace list derives from). */
async function readRegistry() {
  const text = await readFile(STORE, 'utf8')
  const parsed = JSON.parse(text)
  const rows = parsed?.tables?.workspaces ?? {}
  return Object.entries(rows).map(([workspaceId, row]) => ({ workspaceId, ...row }))
}

/** Poll the registry until the predicate holds or the deadline passes. */
async function pollRegistry(predicate, timeoutMs) {
  const started = Date.now()
  let polls = 0
  let last
  while (Date.now() - started < timeoutMs) {
    polls += 1
    try {
      last = await predicate(await readRegistry())
    } catch (error) {
      last = { ok: false, error: errorText(error) }
    }
    if (last?.ok === true) return { ...last, polls, ms: Date.now() - started }
    await sleep(500)
  }
  return { ...(last ?? { ok: false }), polls, ms: Date.now() - started, timedOut: true }
}

export async function apply(ctx) {
  const report = {
    process: process.pid,
    store: STORE,
    registeredTarget: REGISTERED,
    unregisteredTarget: UNREGISTERED,
    services: {
      typertGateway: ctx.typertGateway !== undefined,
      connection: ctx.connection !== undefined,
      tools: ctx.get('tools') !== undefined,
    },
    steps: {},
  }
  const finish = code => {
    process.stdout.write('[smoke] REPORT ' + JSON.stringify(report) + '\n')
    setTimeout(() => process.exit(code), 200)
  }

  // ---- Phase A: the channel ------------------------------------------------
  try {
    const peer = ctx.connection.createPeer({ principal: { kind: 'owner' } })
    report.steps.peer = { ok: typeof peer?.signal?.aborted === 'boolean', principal: peer?.principal?.kind }
    const gateway = new BossGateway(ctx.typertGateway, peer)

    const all = await withRetry(() => gateway.listWorkspaces())
    report.steps.registry = { ok: all.length > 0, workspaces: all.length }

    const sessionId = await withRetry(() => gateway.createSession({ cwd: SANDBOX }))
    report.steps.create = { ok: true, sessionId, via: 'cwd' }
    await gateway.renameSession(sessionId, '[boss] smoke: m0 capability check')
    report.steps.rename = { ok: true }
    await gateway.prompt(sessionId, '回答 OK（只回这两个字符，不要做别的）')
    report.steps.prompt = { ok: true }

    let text = ''
    let events = []
    const deadline = Date.now() + WAIT_MS
    while (Date.now() < deadline) {
      events = await gateway.recentEvents(sessionId)
      text = await gateway.lastAssistantText(sessionId)
      if (text.trim() !== '') break
      await sleep(1000)
    }
    report.steps.page = {
      ok: true,
      eventCount: events.length,
      eventTypes: [...new Set(events.map(event => event.type))].slice(0, 20),
      lastEvent: events.at(-1)?.type ?? null,
    }
    report.steps.output = { ok: text.trim() !== '', text: text.slice(-200) }
  } catch (error) {
    report.steps.channelFailure = { ok: false, error: errorText(error), code: error?.code ?? null }
    finish(1)
    return
  }

  const registry = ctx.get('tools')
  const names = ['boss_dispatch', 'boss_status', 'boss_collect']
  const registered = Object.fromEntries(names.map(toolName => [toolName, registry?.get(toolName) !== undefined]))
  report.steps.registered = { ok: Object.values(registered).every(Boolean), tools: registered }
  if (!report.steps.registered.ok) {
    finish(4)
    return
  }
  const dispatch = registry.get('boss_dispatch')
  const status = registry.get('boss_status')
  const collect = registry.get('boss_collect')

  // ---- Phase B: dispatch into a REGISTERED workspace ----------------------
  let dispatched
  try {
    const known = (await readRegistry()).find(row => row.path === REGISTERED)
    report.steps.target = { ok: known !== undefined, workspaceId: known?.workspaceId ?? null, path: REGISTERED }
    dispatched = await dispatch.execute({
      product: 'smoke-registered',
      goal: '只回一句话：OK，并且按任务书的回报格式给出 JSON 块，summary 写 OK，其余字段给空数组或空字符串。不要读取、不要修改任何文件。',
      workspacePath: REGISTERED,
    })
    report.steps.dispatch = { ok: dispatched?.ok === true, result: dispatched }
    report.steps.workspaceIdReturned = {
      ok: typeof dispatched?.workspaceId === 'string' && dispatched.workspaceId !== '' && dispatched.workspaceId === known?.workspaceId,
      returned: dispatched?.workspaceId ?? null,
      expected: known?.workspaceId ?? null,
      warning: dispatched?.warning ?? null,
    }
    report.steps.registryMembership = await pollRegistry(async rows => {
      const row = rows.find(item => item.workspaceId === dispatched.workspaceId)
      return {
        ok: Array.isArray(row?.sessionIds) && row.sessionIds.includes(dispatched.sessionId),
        workspaceId: dispatched.workspaceId,
        sessionId: dispatched.sessionId,
        sessionCount: row?.sessionIds?.length ?? 0,
        path: row?.path ?? null,
      }
    }, 30000)
  } catch (error) {
    report.steps.dispatchFailure = { ok: false, error: errorText(error) }
    finish(5)
    return
  }

  // ---- Phase C: an unregistered directory degrades loudly -----------------
  try {
    const degraded = await dispatch.execute({
      product: 'smoke-unregistered',
      goal: '只回一句话：OK。不要读取、不要修改任何文件，不要执行任何命令。',
      workspacePath: UNREGISTERED,
    })
    report.steps.dispatchUnregistered = {
      ok: degraded?.ok === true && degraded?.workspaceId === '' && typeof degraded?.warning === 'string',
      workspaceId: degraded?.workspaceId,
      warning: degraded?.warning,
      subtaskId: degraded?.subtaskId,
    }
    const leaked = (await readRegistry()).filter(row => row.path === UNREGISTERED)
    report.steps.unregisteredNotCreated = { ok: leaked.length === 0, matches: leaked.length }
  } catch (error) {
    report.steps.degradedFailure = { ok: false, error: errorText(error) }
  }

  // ---- Phase D: status + collect still work -------------------------------
  try {
    let state = 'running'
    let polls = 0
    let lastStatus
    const deadline = Date.now() + WAIT_MS
    while (Date.now() < deadline) {
      lastStatus = await status.execute({ subtaskId: dispatched.subtaskId })
      state = lastStatus?.subtasks?.[0]?.state ?? state
      polls += 1
      if (state === 'done' || state === 'failed' || state === 'stalled') break
      await sleep(2000)
    }
    report.steps.status = {
      ok: true,
      polls,
      state,
      workspaceId: lastStatus?.subtasks?.[0]?.workspaceId ?? null,
      lastOutput: String(lastStatus?.subtasks?.[0]?.lastOutput ?? '').slice(-300),
    }
    const collected = await collect.execute({ subtaskId: dispatched.subtaskId })
    report.steps.collect = { ok: collected?.state === 'done', result: collected }
  } catch (error) {
    report.steps.tailFailure = { ok: false, error: errorText(error) }
  }

  const pass = report.steps.workspaceIdReturned?.ok
    && report.steps.registryMembership?.ok
    && report.steps.dispatchUnregistered?.ok
    && report.steps.unregisteredNotCreated?.ok
    && report.steps.collect?.ok
  finish(pass ? 0 : 6)
}
