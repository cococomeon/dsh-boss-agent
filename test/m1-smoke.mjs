/**
 * M1 capability smoke, run inside a SEPARATE dsh process with a PRIVATE DSH home
 * (test/run-m1-smoke.sh):
 *   test/run-m1-smoke.sh   (DSH_HOME=<checkout>/.smoke/home dsh --profile web --patch test/boss-m1-smoke.yml --port 0 --no-open)
 *
 * Every phase records evidence and the run exits non-zero unless all of it holds.
 * The live web server and the main task board are never touched.
 *
 *   Phase 0  registration: the probe registers its own sandboxes as workspaces
 *   Phase 1  presets: boss and boss-worker are registered and mount without a
 *            diagnostic
 *   Phase 2  occupancy: a busy registered workspace blocks an explicit dispatch,
 *            and the candidate walk skips it instead of stopping there
 *   Phase 3  boundary diff: only the change OUTSIDE the declared boundary is a
 *            violation; the change inside is not
 *   Phase 4  branch check: a branch switch after dispatch is reported
 *   Phase 5  task board: parent + child card, terminal state through
 *            record-external-outcome, exactly one execution record
 *   Phase 6  boss_close: the turn cancellation is real, and the return value
 *            says exactly what happened
 *   Phase 7  worker surface: the child composed from boss-worker does not expose
 *            boss_dispatch
 */
import { execFile } from 'node:child_process'
import { mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

export const name = 'boss-agent-m1-smoke'
export const inject = ['typertGateway', 'connection', 'tools']

const run = promisify(execFile)

// Every sandbox lives under the checkout's .smoke scratch directory: this run
// must never write into /tmp (outside the workspace) or a product workspace.
const SCRATCH = process.env.BOSS_SMOKE_ROOT ?? join(process.cwd(), '.smoke')
const A = process.env.BOSS_SMOKE_A ?? join(SCRATCH, 'a')
const C = process.env.BOSS_SMOKE_C ?? join(SCRATCH, 'c')
const UNREGISTERED = process.env.BOSS_SMOKE_UNREGISTERED ?? join(SCRATCH, 'unregistered')
const AUDIT = process.env.BOSS_SMOKE_AUDIT ?? join(homedir(), '.dsh', 'boss-agent')
const WAIT_MS = Number(process.env.BOSS_SMOKE_WAIT_MS ?? 240000)
const SLEEP_SECONDS = Number(process.env.BOSS_SMOKE_SLEEP ?? 45)
const TASK_KEY = 'bt-m1-smoke'
const TASK_TITLE = '[boss-test] M1 冒烟：一次 boss 任务（两个子任务）'

/** The run context a tool call would carry; the probe has no agent behind it. */
const EXEC = {}

function errorText(error) {
  return error instanceof Error ? error.name + ': ' + error.message : String(error)
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

async function git(args, cwd) {
  const result = await run('git', ['-C', cwd, ...args])
  return String(result.stdout)
}

/** A fresh git checkout with one committed file inside and one outside the boundary. */
async function prepareRepo(dir) {
  await rm(dir, { recursive: true, force: true })
  await mkdir(join(dir, 'inside'), { recursive: true })
  await mkdir(join(dir, 'outside'), { recursive: true })
  await writeFile(join(dir, 'inside', 'keep.txt'), 'baseline\n', 'utf8')
  await writeFile(join(dir, 'outside', 'keep.txt'), 'baseline\n', 'utf8')
  await writeFile(join(dir, 'README.md'), 'm1 smoke\n', 'utf8')
  await git(['init', '-b', 'main'], dir)
  await git(['add', '-A'], dir)
  await git(['-c', 'user.email=smoke@example.invalid', '-c', 'user.name=smoke', 'commit', '-m', 'baseline'], dir)
  return { dir, branch: (await git(['branch', '--show-current'], dir)).trim() }
}

/** Read one board card through the board's own read tool. */
async function boardCard(getTool, cardId) {
  const value = await getTool.execute({ taskId: cardId }, EXEC)
  return value?.task
}

/** Poll the tool registry until the named tools are mounted (rows load at their own pace). */
async function waitForTools(tools, names, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  let present = []
  while (Date.now() < deadline) {
    present = names.filter(name => tools?.get(name) !== undefined)
    if (present.length === names.length) return { ok: true, present }
    await sleep(500)
  }
  return { ok: false, present }
}

export async function apply(ctx) {
  const report = { process: process.pid, home: process.env.DSH_HOME ?? null, workspaces: { a: A, c: C, unregistered: UNREGISTERED }, steps: {} }
  const finish = code => {
    process.stdout.write('[smoke] REPORT ' + JSON.stringify(report) + '\n')
    setTimeout(() => process.exit(code), 200)
  }
  const steps = report.steps
  const tools = ctx.get('tools')

  // ---- Phase 0: registration + late-loaded rows ---------------------------
  steps.toolWait = await waitForTools(tools, ['boss_dispatch', 'workspace_guard_check', 'task_board_create', 'task_board_manage', 'task_board_get'], 60000)
  const dispatch = tools?.get('boss_dispatch')
  const status = tools?.get('boss_status')
  const collect = tools?.get('boss_collect')
  const close = tools?.get('boss_close')
  steps.registered = {
    ok: [dispatch, status, collect, close].every(tool => typeof tool?.execute === 'function') && steps.toolWait.ok,
    bossTools: ['boss_dispatch', 'boss_status', 'boss_collect', 'boss_close'].filter(n => tools?.get(n) !== undefined),
    boardTools: ['task_board_create', 'task_board_manage', 'task_board_get'].filter(n => tools?.get(n) !== undefined),
    guardTool: tools?.get('workspace_guard_check') !== undefined,
  }
  if (!steps.registered.ok) {
    finish(10)
    return
  }

  steps.sandboxes = { ok: true, a: await prepareRepo(A), c: await prepareRepo(C), unregistered: await prepareRepo(UNREGISTERED) }
  const register = tools.get('workspace_guard_register')
  // Register by REAL path: this platform's /tmp is a symlink to /private/tmp, and
  // the guard matches its registry by canonical path.
  const registeredA = await register.execute({ path: await realpath(A), title: 'boss m1 sandbox A' }, EXEC)
  const registeredC = await register.execute({ path: await realpath(C), title: 'boss m1 sandbox C' }, EXEC)
  steps.regions = {
    ok: registeredA?.ok === true && registeredC?.ok === true,
    a: { ok: registeredA?.ok === true, workspaceId: registeredA?.workspaceId ?? null, code: registeredA?.code ?? null },
    c: { ok: registeredC?.ok === true, workspaceId: registeredC?.workspaceId ?? null, code: registeredC?.code ?? null },
  }

  // ---- Phase 1: presets ---------------------------------------------------
  const presets = ctx.get('agentPresets')
  const wanted = ['boss', 'boss-worker']
  let roster = []
  const presetDeadline = Date.now() + 45000
  while (Date.now() < presetDeadline) {
    try {
      roster = await presets.list()
    } catch (error) {
      steps.presetsError = errorText(error)
      roster = []
    }
    if (wanted.every(id => roster.some(row => row.id === id))) break
    await sleep(500)
  }
  steps.presets = {
    ok: wanted.every(id => roster.some(row => row.id === id && row.broken === undefined)),
    registered: roster.filter(row => wanted.includes(row.id)).map(row => ({ id: row.id, broken: row.broken ?? null })),
    all: roster.map(row => row.id),
  }
  try {
    steps.presetsAudit = JSON.parse(await readFile(join(AUDIT, 'presets.json'), 'utf8'))
  } catch (error) {
    steps.presetsAudit = { readFailed: errorText(error) }
  }

  const cardIds = []
  const track = result => {
    if (result?.cardId !== undefined) cardIds.push({ id: result.cardId, kind: 'child' })
    if (result?.parentCardId !== undefined) cardIds.push({ id: result.parentCardId, kind: 'parent' })
    return result
  }

  // ---- Phase 2: occupancy ------------------------------------------------
  let sleeper
  let walked
  try {
    sleeper = track(await dispatch.execute({
      product: 'boss-test-sleeper',
      goal: '先用 bash 执行一条命令 sleep ' + SLEEP_SECONDS + '（等它真的跑完），然后只用一句话回答：slept。不要做别的事，不要读文件。',
      workspacePath: A,
    }, EXEC))
    steps.sleeperDispatch = { ok: sleeper?.ok === true, result: sleeper }
    await sleep(6000)
    const guard = tools.get('workspace_guard_check')
    const judged = await guard.execute({ path: await realpath(A) }, EXEC)
    steps.guardBefore = {
      occupied: judged?.workspace?.occupied ?? null,
      owner: judged?.workspace?.owner ?? null,
      occupants: (judged?.workspace?.occupants ?? []).map(item => ({ sessionId: item.sessionId, relation: item.relation, kinds: item.activity })),
      clean: judged?.workspace?.clean ?? null,
      dirtyCount: judged?.workspace?.dirtyCount ?? null,
    }
    const blocked = await dispatch.execute({ product: 'boss-test-blocked', goal: '不应被执行。', workspacePath: A }, EXEC)
    steps.blocked = {
      ok: blocked?.ok === false && blocked?.code === 'workspace-blocked',
      code: blocked?.code ?? null,
      message: blocked?.message ?? null,
      candidates: blocked?.candidates ?? null,
    }
    walked = track(await dispatch.execute({
      product: 'walk',
      // Both dispatches name the same boss task: one parent card, two subtasks.
      taskKey: TASK_KEY,
      taskTitle: TASK_TITLE,
      goal: '只回一个 json 代码块（三反引号包起来，语言标记 json）：summary 写 OK，changedFiles、commands、evidence、artifacts、open 都给空数组，branch 写当前分支。不要读取或修改任何文件，不要执行任何命令。',
    }, EXEC))
    steps.walk = {
      ok: walked?.ok === true && walked?.workspacePath === C,
      workspacePath: walked?.workspacePath ?? null,
      warning: walked?.warning ?? null,
      subtaskId: walked?.subtaskId ?? null,
      workspaceId: walked?.workspaceId ?? null,
      cardId: walked?.cardId ?? null,
      parentCardId: walked?.parentCardId ?? null,
    }
    // The walked subtask is the one with a PINNED workspace, so it is also the
    // board evidence that a pinned child card settles through the board channel.
    let walkedLast
    const walkDeadline = Date.now() + WAIT_MS
    while (Date.now() < walkDeadline) {
      walkedLast = await status.execute({ subtaskId: walked.subtaskId }, EXEC)
      const row = walkedLast?.subtasks?.[0]
      if (row?.state === 'done' || (row?.lastOutput ?? '') !== '' || row?.state === 'stalled') break
      await sleep(2000)
    }
    const walkedCollected = await collect.execute({ subtaskId: walked.subtaskId }, EXEC)
    steps.walkCollect = { ok: walkedCollected?.state === 'done', state: walkedCollected?.state ?? null, warnings: walkedCollected?.warnings ?? [], boardWarning: walkedCollected?.boardWarning ?? null }
  } catch (error) {
    steps.occupancyFailure = { ok: false, error: errorText(error) }
  }

  // ---- Phase 3/4: boundary + branch --------------------------------------
  let boundaryRun
  try {
    boundaryRun = track(await dispatch.execute({
      product: 'boss-test-boundary',
      taskKey: TASK_KEY,
      goal: '只回一个 json 代码块（三反引号包起来，语言标记 json）：summary 写 OK，changedFiles、commands、evidence、artifacts、open 都给空数组，branch 写当前分支。不要读取或修改任何文件，不要执行任何命令。',
      workspacePath: UNREGISTERED,
      boundary: ['inside'],
    }, EXEC))
    steps.boundaryDispatch = {
      ok: boundaryRun?.ok === true,
      result: boundaryRun,
    }
    let last
    const deadline = Date.now() + WAIT_MS
    while (Date.now() < deadline) {
      last = await status.execute({ subtaskId: boundaryRun.subtaskId }, EXEC)
      const row = last?.subtasks?.[0]
      if (row?.state === 'done' || (row?.lastOutput ?? '') !== '' || row?.state === 'stalled') break
      await sleep(2000)
    }
    steps.boundaryStatus = { state: last?.subtasks?.[0]?.state ?? null, lastOutput: String(last?.subtasks?.[0]?.lastOutput ?? '').slice(-200) }

    // Simulate exactly the child's writes: one inside, one outside, then a branch switch.
    await writeFile(join(UNREGISTERED, 'inside', 'added.txt'), 'inside\n', 'utf8')
    await writeFile(join(UNREGISTERED, 'outside', 'added.txt'), 'outside\n', 'utf8')
    await git(['checkout', '-b', 'm1-test-branch'], UNREGISTERED)
    steps.afterChildWrites = {
      branch: (await git(['branch', '--show-current'], UNREGISTERED)).trim(),
      porcelain: (await git(['status', '--porcelain'], UNREGISTERED)).trim().split('\n').filter(Boolean),
    }

    const collected = await collect.execute({ subtaskId: boundaryRun.subtaskId }, EXEC)
    steps.collect = {
      ok: collected?.state === 'done',
      state: collected?.state ?? null,
      reason: collected?.reason ?? null,
      boundary: collected?.boundary ?? null,
      branchCheck: collected?.branchCheck ?? null,
      warnings: collected?.warnings ?? [],
      boardWarning: collected?.boardWarning ?? null,
      violationsOnlyOutside: JSON.stringify(collected?.boundary?.violations ?? []) === JSON.stringify(['outside/added.txt']),
      insideNotReported: !(collected?.boundary?.violations ?? []).includes('inside/added.txt'),
      branchMismatchReported: collected?.branchCheck?.match === false,
    }
  } catch (error) {
    steps.boundaryFailure = { ok: false, error: errorText(error) }
  }

  // ---- Phase 5: task board tree -------------------------------------------
  // What this phase has to prove: TWO subtasks of ONE boss task land under ONE
  // parent card, through the board's own parentId (depth 0 -> depth 1), not as
  // two sibling roots that merely share a tag.
  try {
    const getTool = tools.get('task_board_get')
    const childIds = [walked?.cardId, boundaryRun?.cardId].filter(id => typeof id === 'string')
    const parents = [walked?.parentCardId, boundaryRun?.parentCardId]
    steps.board = {
      taskKey: TASK_KEY,
      childIds,
      parentIds: parents,
      parentReused: parents[0] !== undefined && parents[0] === parents[1],
    }
    const parentId = parents[0]
    if (parentId !== undefined) {
      const parent = await boardCard(getTool, parentId)
      const childrenOfParent = (parent?.subtasks ?? []).map(row => ({ id: row.id, status: row.status, parentId: row.parentId ?? null }))
      steps.board.parent = {
        id: parentId,
        status: parent?.status ?? null,
        title: parent?.title ?? null,
        promptHead: String(parent?.prompt ?? '').split('\n')[0].slice(0, 160),
        promptIsEmpty: String(parent?.prompt ?? '').trim() === '',
        tags: (parent?.tags ?? []).map(tag => tag.name),
        depth: parent?.depth ?? null,
        subtaskCount: childrenOfParent.length,
        subtasks: childrenOfParent,
        executions: (parent?.executions ?? []).length,
      }
    }
    const children = []
    for (const childId of childIds) {
      const child = await boardCard(getTool, childId)
      children.push({
        id: childId,
        status: child?.status ?? null,
        depth: child?.depth ?? null,
        parentId: child?.parentId ?? null,
        title: child?.title ?? null,
        workspaceId: child?.workspaceId ?? null,
        tags: (child?.tags ?? []).map(tag => tag.name),
        promptHead: String(child?.prompt ?? '').split('\n')[0].slice(0, 80),
        executions: (child?.executions ?? []).map(item => ({ result: item.result, initiatedBy: item.initiatedBy, external: item.external === true })),
      })
    }
    steps.board.children = children
    const parent = steps.board.parent
    steps.board.treeOk = parent !== undefined
      && steps.board.parentReused
      && parent.depth === 0
      && parent.subtaskCount === 2
      && parent.subtasks.every(row => row.parentId === parentId)
      && parent.promptIsEmpty === false
      && parent.title !== null
      && children.length === 2
      && children.every(row => row.depth === 1 && row.parentId === parentId)
      // The parent must not be a copy of a subtask title.
      && children.every(row => row.title !== parent.title)
    steps.board.childrenSettled = children.length === 2
      && children.every(row => row.status === 'done'
        && row.executions.length === 1
        && row.executions[0].result === 'succeeded'
        && row.executions[0].initiatedBy === 'boss-agent'
        && row.executions[0].external === true)
    // The parent has to survive the children's settlement, not be consumed by it.
    const again = parentId === undefined ? undefined : await boardCard(getTool, parentId)
    steps.board.parentAfterSettle = {
      readable: again !== undefined,
      status: again?.status ?? null,
      subtaskCount: (again?.subtasks ?? []).length,
    }
    steps.board.parentOk = steps.board.parentAfterSettle.readable === true
      && steps.board.parentAfterSettle.subtaskCount === 2
  } catch (error) {
    steps.boardFailure = { ok: false, error: errorText(error) }
  }

  // ---- Phase 7: worker surface -------------------------------------------
  try {
    const mask = JSON.parse(await readFile(join(AUDIT, 'worker-tool-mask.json'), 'utf8'))
    const row = Array.isArray(mask) ? mask.find(entry => entry.sessionId === boundaryRun?.sessionId) : undefined
    steps.workerMask = {
      ok: row !== undefined && Array.isArray(row.denied) && row.denied.includes('boss_dispatch'),
      row: row ?? null,
      entries: Array.isArray(mask) ? mask.length : null,
    }
    if (boundaryRun?.sessionId !== undefined) {
      const gatewayModule = await import('../lib/gateway.js')
      const gateway = new gatewayModule.BossGateway(ctx.typertGateway, ctx.connection.createPeer({ principal: { kind: 'owner' } }))
      await gateway.prompt(boundaryRun.sessionId, '只看你自己的工具列表回答，不要调用任何工具：你的工具里是否有一个叫 boss_dispatch 的工具？有就只回 HAS，没有就只回 NONE。')
      let answer = ''
      const deadline = Date.now() + WAIT_MS
      while (Date.now() < deadline) {
        answer = await gateway.lastAssistantText(boundaryRun.sessionId).catch(() => '')
        const tail = answer.slice(-160)
        if (/NONE/u.test(tail) || /HAS/u.test(tail)) break
        await sleep(2000)
      }
      const tail = answer.slice(-200)
      steps.workerSurface = { ok: /NONE/u.test(tail) && !/HAS/u.test(tail), answer: tail }
    }
  } catch (error) {
    steps.workerMaskFailure = { ok: false, error: errorText(error) }
  }

  // ---- Phase 6: boss_close ------------------------------------------------
  try {
    const closed = await close.execute({ subtaskId: sleeper?.subtaskId, archive: false }, EXEC)
    steps.close = { ok: closed?.ok === true && closed?.did?.turnCancelled === true, result: closed }
    await sleep(3000)
    const after = await status.execute({ subtaskId: sleeper?.subtaskId }, EXEC)
    steps.closeEffect = {
      state: after?.subtasks?.[0]?.state ?? null,
      closed: after?.subtasks?.[0]?.closed ?? null,
      lastOutput: String(after?.subtasks?.[0]?.lastOutput ?? '').slice(-200),
    }
    const closedWalk = walked?.subtaskId === undefined ? undefined : await close.execute({ subtaskId: walked.subtaskId, archive: false }, EXEC)
    steps.closeWalked = { ok: closedWalk?.ok === true, result: closedWalk }
    if (boundaryRun?.subtaskId !== undefined) await close.execute({ subtaskId: boundaryRun.subtaskId, archive: false }, EXEC)
  } catch (error) {
    steps.closeFailure = { ok: false, error: errorText(error) }
  }

  // ---- Phase 8: an M0-era ledger record still reads ----------------------
  try {
    const ledgerPath = join(homedir(), '.dsh', 'boss-agent', 'ledger.json')
    const ledger = JSON.parse(await readFile(ledgerPath, 'utf8'))
    const legacy = Object.entries(ledger.subtasks ?? {}).find(([, record]) => record?.baseline !== undefined && record.baseline.digest === undefined)
    if (legacy === undefined) {
      steps.legacyLedger = { ok: true, note: 'no M0-era record in this ledger, so there is nothing to prove' }
    } else {
      const read = await status.execute({ subtaskId: legacy[0] }, EXEC)
      const row = read?.subtasks?.[0]
      // boss_collect on a pre-M2 record: it must answer from the ledger instead of
      // crashing on a session that this process cannot see.
      const legacyCollected = await collect.execute({ subtaskId: legacy[0] }, EXEC)
      steps.legacyCollect = {
        ok: legacyCollected?.ok !== false
          && (legacyCollected?.state === 'done' || legacyCollected?.state === 'failed' || legacyCollected?.state === 'yielded'),
        state: legacyCollected?.state ?? null,
        source: legacyCollected?.reportSource ?? null,
        reason: legacyCollected?.reason ?? null,
      }
      steps.legacyLedger = {
        ok: read?.ok === true && row?.subtaskId === legacy[0] && typeof row?.state === 'string',
        subtaskId: legacy[0],
        state: row?.state ?? null,
        product: row?.product ?? null,
        recordKeys: Object.keys(legacy[1]),
        note: row?.note ?? null,
        warnings: row?.warnings ?? null,
      }
    }
  } catch (error) {
    steps.legacyLedgerFailure = { ok: false, error: errorText(error) }
  }

  // ---- cleanup: archive every test card ----------------------------------
  try {
    const manage = tools.get('task_board_manage')
    const archived = []
    for (const entry of cardIds) {
      const value = await manage.execute({ taskId: entry.id, action: 'archive' }, EXEC)
      archived.push({ id: entry.id, kind: entry.kind, ok: value?.ok === true, code: value?.code ?? null })
    }
    steps.archived = archived
  } catch (error) {
    steps.archiveFailure = { ok: false, error: errorText(error) }
  }

  const pass = steps.registered?.ok
    && steps.regions?.ok
    && steps.presets?.ok
    && steps.sleeperDispatch?.ok
    && steps.blocked?.ok
    && steps.walk?.ok
    && steps.boundaryDispatch?.ok
    && steps.collect?.ok
    && steps.collect?.violationsOnlyOutside
    && steps.collect?.insideNotReported
    && steps.collect?.branchMismatchReported
    && steps.board?.treeOk
    && steps.board?.childrenSettled
    && steps.board?.parentOk
    && steps.walkCollect?.ok
    && steps.workerMask?.ok
    && steps.workerSurface?.ok
    && steps.close?.ok
    && steps.legacyLedger?.ok
    && steps.legacyCollect?.ok
  finish(pass ? 0 : 11)
}
