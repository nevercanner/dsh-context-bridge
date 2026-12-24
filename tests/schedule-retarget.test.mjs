import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { MAX_REBIND_ATTEMPTS, rebindScheduleTargets } from '../src/schedule-retarget.js'
import { runHandoff } from '../src/handoff-host.js'
import { createAutoHandoff } from '../src/auto-handoff.js'

const handoffDir = await mkdtemp(join(tmpdir(), 'bridge-schedule-handoff-'))
process.env.DSH_CONTEXT_BRIDGE_HANDOFF_DIR = handoffDir
delete process.env.DSH_CONTEXT_BRIDGE_HANDOFF_FILE_NAME
after(async () => { await rm(handoffDir, { recursive: true, force: true }) })

const OLD = 'session-old'
const NEW = 'session-new'
const STAMP = '2026-12-24T14:42:26.451Z'
const clone = (value) => structuredClone(value)

function task(id, overrides = {}) {
  return {
    id,
    kind: 'schedule',
    title: `任务 ${id}`,
    prompt: `执行 ${id}`,
    rrule: 'FREQ=DAILY;BYHOUR=15;BYMINUTE=30',
    scheduledAt: '2026-12-25T07:30:00.000Z',
    target: { kind: 'session', sessionId: OLD },
    involvedSessionIds: [OLD],
    status: 'active',
    createdAt: '2026-12-24T14:00:00.000Z',
    updatedAt: STAMP,
    ...overrides,
  }
}

/** Native schedule 的有状态替身：分页、active 过滤、view、CAS edit 都按真实契约走。 */
function fakeSchedule(initial = []) {
  const entries = new Map(initial.map((item) => [item.id, clone(item)]))
  const hooks = {}
  let clock = Date.parse('2026-12-25T00:00:00.000Z')
  const calls = { list: [], view: [], edit: [] }
  const schedule = {
    entries,
    hooks,
    calls,
    touch(id, change = {}) {
      const current = entries.get(id)
      Object.assign(current, clone(change))
      current.updatedAt = new Date(clock++).toISOString()
      return current
    },
    async list(request = {}) {
      calls.list.push(clone(request))
      if (hooks.onList !== undefined) return hooks.onList(request)
      const limit = request.limit ?? 100
      const offset = request.offset ?? 0
      const all = [...entries.values()].filter((item) => request.active === undefined || (item.status === 'active') === request.active)
      const items = all.slice(offset, offset + limit)
      return { items: clone(items), shown: items.length, total: all.length, limit, offset }
    },
    async view(request) {
      calls.view.push(request.id)
      const current = entries.get(request.id)
      return current === undefined ? { id: request.id, code: 'schedule_not_found' } : clone(current)
    },
    async edit(request, actorSessionId) {
      calls.edit.push({ request: clone(request), actorSessionId })
      if (hooks.onEdit !== undefined) await hooks.onEdit(request, actorSessionId)
      const current = entries.get(request.id)
      if (current === undefined) return { id: request.id, code: 'schedule_not_found' }
      if (request.expectedUpdatedAt !== undefined && request.expectedUpdatedAt !== current.updatedAt) {
        return { id: request.id, code: 'schedule_conflict' }
      }
      if (request.patch?.target !== undefined) current.target = clone(request.patch.target)
      if (request.patch?.active === false) current.status = 'paused'
      if (request.patch?.active === true) current.status = 'active'
      if (actorSessionId !== undefined && !current.involvedSessionIds.includes(actorSessionId)) {
        current.involvedSessionIds.push(actorSessionId)
      }
      current.updatedAt = new Date(clock++).toISOString()
      return clone(current)
    },
    /** 模拟 dsh-schedule 的 workspace/session-stop：只删仍绑定该会话的活跃任务。 */
    stopForSession(sessionId) {
      const removed = []
      for (const [id, current] of entries) {
        if (current.status === 'active' && current.target.kind === 'session' && current.target.sessionId === sessionId) {
          removed.push(id)
          entries.delete(id)
        }
      }
      return removed
    },
  }
  return schedule
}

function ctxWith(schedule, logs = { info: [], warn: [], debug: [] }) {
  return {
    get(name) {
      if (name === 'schedule') return schedule
      if (name === 'logger') return {
        info: (line) => logs.info.push(String(line)),
        warn: (line) => logs.warn.push(String(line)),
        debug: (line) => logs.debug.push(String(line)),
      }
      return undefined
    },
  }
}

function taskSnapshot(schedule) {
  return Object.fromEntries([...schedule.entries].map(([id, current]) => [id, clone(current)]))
}

test('只改绑指向旧会话的 active/session 任务，保留规则与提示词，并传 expectedUpdatedAt CAS', async () => {
  const target = task('daily')
  const schedule = fakeSchedule([
    target,
    task('paused', { status: 'paused', target: { kind: 'session', sessionId: OLD } }),
    task('ended', { status: 'ended' }),
    task('other-session', { target: { kind: 'session', sessionId: 'session-other' } }),
    task('fresh-target', { target: { kind: 'new' }, rrule: undefined, scheduledAt: undefined }),
  ])
  const before = taskSnapshot(schedule)
  const logs = { info: [], warn: [], debug: [] }
  const ctx = ctxWith(schedule, logs)
  const result = await rebindScheduleTargets(ctx, { sourceSessionId: OLD, newSessionId: NEW })

  assert.equal(result.status, 'retargeted')
  assert.equal(result.pending, false)
  assert.equal(result.matched, 1)
  assert.deepEqual(result.retargeted, ['daily'])
  assert.deepEqual(result.skipped, [])
  assert.deepEqual(result.failed, [])
  assert.match(result.detail, /已将 1 个活跃定时任务/)
  assert.deepEqual(schedule.calls.list, [{ active: true, limit: 500, offset: 0 }])
  assert.equal(schedule.calls.edit.length, 1)
  assert.deepEqual(schedule.calls.edit[0], {
    request: { id: 'daily', patch: { target: { kind: 'session', sessionId: NEW } }, expectedUpdatedAt: STAMP },
    actorSessionId: NEW,
  })
  const moved = schedule.entries.get('daily')
  assert.deepEqual(moved.target, { kind: 'session', sessionId: NEW })
  for (const field of ['id', 'kind', 'title', 'prompt', 'rrule', 'scheduledAt', 'createdAt', 'lastDelivery', 'status']) {
    assert.deepEqual(moved[field], before.daily[field], `${field} 必须原样保留`)
  }
  assert.ok(moved.involvedSessionIds.includes(NEW))
  assert.ok(Date.parse(moved.updatedAt) > Date.parse(before.daily.updatedAt))
  assert.deepEqual(schedule.entries.get('paused'), before.paused)
  assert.deepEqual(schedule.entries.get('ended'), before.ended)
  assert.deepEqual(schedule.entries.get('other-session'), before['other-session'])
  assert.deepEqual(schedule.entries.get('fresh-target'), before['fresh-target'])
  assert.ok(logs.info.some((line) => line.includes('schedule retarget:') && line.includes('daily') === false && line.includes(NEW)))
  assert.equal(logs.warn.length, 0)

  // 幂等：再次执行已无指向旧会话的 active 任务，不发任何 edit。
  const again = await rebindScheduleTargets(ctx, { sourceSessionId: OLD, newSessionId: NEW })
  assert.equal(again.status, 'noop')
  assert.equal(again.matched, 0)
  assert.equal(again.pending, false)
  assert.equal(schedule.calls.edit.length, 1)
})

test('超过一页的活跃任务按 total 翻页，不遗漏第二个 500 条之后的目标', async () => {
  const initial = []
  for (let index = 0; index < 501; index += 1) {
    initial.push(task(`other-${index}`, { target: { kind: 'session', sessionId: 'session-unrelated' } }))
  }
  initial.push(task('tail'))
  const schedule = fakeSchedule(initial)
  const result = await rebindScheduleTargets(ctxWith(schedule), { sourceSessionId: OLD, newSessionId: NEW })
  assert.equal(result.status, 'retargeted')
  assert.deepEqual(result.retargeted, ['tail'])
  assert.equal(result.matched, 1)
  assert.deepEqual(schedule.calls.list.map((request) => request.offset), [0, 500])
  assert.deepEqual(schedule.calls.list.map((request) => request.limit), [500, 500])
  assert.equal(schedule.entries.get('tail').target.sessionId, NEW)
})

test('CAS 冲突后用 view 重读新修订再改绑，不覆盖同时发生的其它编辑', async () => {
  const schedule = fakeSchedule([task('daily')])
  let first = true
  let touchedRevision
  schedule.hooks.onEdit = () => {
    if (!first) return
    first = false
    // 模拟用户在改绑提交前刚修改了任务时间：updatedAt 前进，旧快照必须冲突。
    touchedRevision = schedule.touch('daily', { rrule: 'FREQ=WEEKLY;BYDAY=MO;BYHOUR=9;BYMINUTE=0' }).updatedAt
  }
  const result = await rebindScheduleTargets(ctxWith(schedule), { sourceSessionId: OLD, newSessionId: NEW })
  assert.equal(result.status, 'retargeted')
  assert.deepEqual(result.retargeted, ['daily'])
  assert.deepEqual(schedule.calls.view, ['daily'])
  assert.equal(schedule.calls.edit.length, 2)
  const [firstCall, secondCall] = schedule.calls.edit
  assert.equal(firstCall.request.expectedUpdatedAt, STAMP)
  const moved = schedule.entries.get('daily')
  assert.notEqual(secondCall.request.expectedUpdatedAt, STAMP)
  assert.equal(secondCall.request.expectedUpdatedAt, touchedRevision, '重试必须使用 view 读到的修订号')
  assert.equal(moved.rrule, 'FREQ=WEEKLY;BYDAY=MO;BYHOUR=9;BYMINUTE=0', '并发改的规则不能被旧快照覆盖')
  assert.equal(moved.target.sessionId, NEW)
})

test('冲突后重读发现目标已被并发改走：跳过，不算失败、不重复编辑', async () => {
  const schedule = fakeSchedule([task('daily')])
  schedule.hooks.onEdit = () => {
    if (schedule.calls.edit.length === 1) {
      schedule.touch('daily', { target: { kind: 'session', sessionId: 'session-manual' } })
    }
  }
  const result = await rebindScheduleTargets(ctxWith(schedule), { sourceSessionId: OLD, newSessionId: NEW })
  assert.equal(result.status, 'noop')
  assert.equal(result.pending, false)
  assert.equal(result.matched, 1)
  assert.deepEqual(result.retargeted, [])
  assert.equal(result.skipped.length, 1)
  assert.equal(result.skipped[0].id, 'daily')
  assert.match(result.skipped[0].reason, /其他操作/)
  assert.equal(schedule.calls.edit.length, 1)
  assert.equal(schedule.calls.view.length, 1)
  assert.equal(schedule.entries.get('daily').target.sessionId, 'session-manual')
})

test('持续冲突有次数上限并标成待重试，不盲写', async () => {
  const schedule = fakeSchedule([task('daily')])
  schedule.hooks.onEdit = () => { schedule.touch('daily', { title: `并发 ${schedule.calls.edit.length}` }) }
  const result = await rebindScheduleTargets(ctxWith(schedule), { sourceSessionId: OLD, newSessionId: NEW })
  assert.equal(result.status, 'failed')
  assert.equal(result.pending, true)
  assert.equal(schedule.calls.edit.length, MAX_REBIND_ATTEMPTS)
  assert.equal(schedule.calls.view.length, MAX_REBIND_ATTEMPTS - 1)
  assert.equal(result.failed[0].id, 'daily')
  assert.match(result.failed[0].error, /版本冲突/)
  assert.equal(schedule.entries.get('daily').target.sessionId, OLD)
})

test('同一批里一个任务 edit 抛错：其余任务照常改绑，结果 partial 且待重试可收敛', async () => {
  const schedule = fakeSchedule([task('a'), task('b')])
  schedule.hooks.onEdit = (request) => { if (request.id === 'a') throw new Error('disk busy') }
  const ctx = ctxWith(schedule)
  const first = await rebindScheduleTargets(ctx, { sourceSessionId: OLD, newSessionId: NEW })
  assert.equal(first.status, 'partial')
  assert.equal(first.pending, true)
  assert.deepEqual(first.retargeted, ['b'])
  assert.deepEqual(first.failed, [{ id: 'a', error: 'disk busy' }])
  assert.match(first.detail, /旧会话暂不归档/)
  assert.equal(schedule.entries.get('a').target.sessionId, OLD)
  assert.equal(schedule.entries.get('b').target.sessionId, NEW)

  delete schedule.hooks.onEdit
  const retry = await rebindScheduleTargets(ctx, { sourceSessionId: OLD, newSessionId: NEW })
  assert.equal(retry.status, 'retargeted')
  assert.equal(retry.pending, false)
  assert.equal(retry.matched, 1, '已改绑的 b 不再重复提交')
  assert.deepEqual(retry.retargeted, ['a'])
  assert.equal(schedule.entries.get('a').target.sessionId, NEW)
  assert.equal(schedule.entries.get('b').target.sessionId, NEW)
})

test('list 抛错视为不确定失败并保留旧会话；服务缺失/旧版接口缺失则安静跳过', async () => {
  const broken = fakeSchedule([task('daily')])
  broken.hooks.onList = async () => { throw new Error('storage offline') }
  const failed = await rebindScheduleTargets(ctxWith(broken), { sourceSessionId: OLD, newSessionId: NEW })
  assert.equal(failed.status, 'failed')
  assert.equal(failed.pending, true)
  assert.ok(failed.failed[0].id === null)
  assert.match(failed.failed[0].error, /storage offline/)
  assert.equal(broken.calls.edit.length, 0)

  for (const schedule of [undefined, {}, { list() {} }, { list() {}, edit: undefined }]) {
    const result = await rebindScheduleTargets(ctxWith(schedule), { sourceSessionId: OLD, newSessionId: NEW })
    assert.equal(result.status, 'unavailable')
    assert.equal(result.pending, false)
    assert.deepEqual(result.failed, [])
  }
})

test('任务缺 updatedAt 时拒绝无条件覆盖，标为待重试', async () => {
  const schedule = fakeSchedule([task('legacy', { updatedAt: undefined })])
  const result = await rebindScheduleTargets(ctxWith(schedule), { sourceSessionId: OLD, newSessionId: NEW })
  assert.equal(result.status, 'failed')
  assert.equal(result.pending, true)
  assert.equal(schedule.calls.edit.length, 0)
  assert.equal(schedule.entries.get('legacy').target.sessionId, OLD)
})

function eventsOfRounds(rounds) {
  const events = []
  for (let turn = 1; turn <= rounds; turn += 1) {
    events.push({ type: 'turn/start', data: { turn } })
    events.push({ type: 'user/message', data: { turn, message: { role: 'user', content: [{ type: 'text', text: `第 ${turn} 轮的要求` }] } } })
    events.push({ type: 'assistant/message', data: { turn, message: { role: 'assistant', content: [{ type: 'text', text: `第 ${turn} 轮完成` }] } } })
    events.push({ type: 'turn/end', data: { turn, reason: { kind: 'completed' } } })
  }
  return events
}

function hostFor({ dir, schedule, events = eventsOfRounds(2) }) {
  const logs = { info: [], warn: [], debug: [] }
  const created = []
  const archived = []
  const services = {
    logger: {
      info: (line) => logs.info.push(String(line)),
      warn: (line) => logs.warn.push(String(line)),
      debug: (line) => logs.debug.push(String(line)),
    },
    agents: {
      async create(options) {
        created.push(options)
        return { agent: { id: options.sessionId, followup() {} } }
      },
      get() { return { id: 'live', followup() {} } },
    },
    sessionQuery: {
      async observeSession() {
        const observation = { header: { cwd: dir }, events: [{ type: 'system/message', data: { message: { role: 'system', content: [{ type: 'text', text: '系统提示' }] } } }, ...events] }
        observation[Symbol.dispose] = () => {}
        return observation
      },
    },
    tokenMeter: { measure: () => ({ totalTokens: 1 }) },
    workingDirectory: { get: () => dir },
    workspaceRegistry: {
      list: () => [{ path: dir, sessionIds: [OLD] }],
      async archiveSession(id) {
        archived.push(id)
        if (schedule !== undefined) schedule.stopForSession(id)
      },
    },
    sessionTitle: { get: () => ({ title: '主会话', source: { kind: 'user' } }), current: () => '主会话' },
  }
  if (schedule !== undefined) services.schedule = schedule
  return { ctx: { get: (name) => services[name], on: () => () => {} }, logs, created, archived }
}

test('runHandoff：先投递并改绑，再归档旧会话；归档触发的 stop 不会删除已迁移任务', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-schedule-host-'))
  try {
    const schedule = fakeSchedule([task('daily')])
    const host = hostFor({ dir, schedule })
    const result = await runHandoff(host.ctx, { sourceSessionId: OLD, projectRoot: dir, randomUUID: () => 'successor', config: {} })
    assert.equal(result.ok, true, result.detail)
    assert.equal(result.sessionId, 'session-successor')
    assert.equal(result.archivedOldSession, true)
    assert.equal(result.scheduleRetarget.status, 'retargeted')
    assert.deepEqual(result.scheduleRetarget.retargeted, ['daily'])
    assert.match(result.detail, /已将 1 个活跃定时任务/)
    assert.deepEqual(host.archived, [OLD])
    assert.equal(host.created.length, 1)
    assert.deepEqual(schedule.entries.get('daily').target, { kind: 'session', sessionId: 'session-successor' })
    assert.ok(schedule.entries.has('daily'), '归档旧会话后任务必须仍然存在')
    assert.equal(schedule.calls.edit.length, 1)
    assert.equal(schedule.calls.edit[0].actorSessionId, 'session-successor')
    assert.ok(host.logs.info.some((line) => line.includes('schedule retarget:')))
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('runHandoff：改绑失败时新会话已接手但旧会话暂不归档，任务不被 stop 删除', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-schedule-defer-'))
  try {
    const schedule = fakeSchedule([task('daily')])
    schedule.hooks.onEdit = () => { throw new Error('temporary schedule failure') }
    const host = hostFor({ dir, schedule })
    const result = await runHandoff(host.ctx, { sourceSessionId: OLD, projectRoot: dir, randomUUID: () => 'successor', config: {} })
    assert.equal(result.ok, true)
    assert.equal(result.sessionId, 'session-successor')
    assert.equal(result.archivedOldSession, false)
    assert.equal(result.scheduleRetarget.pending, true)
    assert.deepEqual(result.scheduleRetarget.failed, [{ id: 'daily', error: 'temporary schedule failure' }])
    assert.deepEqual(host.archived, [], '有任务未改绑时不得调用 archiveSession')
    assert.equal(schedule.entries.get('daily').target.sessionId, OLD)
    assert.match(result.detail, /旧会话暂不归档/)
    assert.match(result.detail, /temporary schedule failure/)
    assert.ok(host.logs.warn.some((line) => line.includes('schedule retarget pending')))
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('自动交接：改绑瞬时失败保留旧会话；下一轮先重试改绑成功，再归档且不重复建会话', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-schedule-auto-'))
  try {
    await writeFile(join(dir, '.dsh-bridge.json'), JSON.stringify({ enabled: true, autoHandoff: true, handoffRounds: 1 }), 'utf8')
    const events = eventsOfRounds(1)
    const schedule = fakeSchedule([task('daily')])
    schedule.hooks.onEdit = () => { throw new Error('transient offline') }
    const host = hostFor({ dir, schedule, events })
    const auto = createAutoHandoff({ ctx: host.ctx, logger: host.ctx.get('logger'), inFlight: new Set(), randomUUID: () => 'recovered' })
    const session = { id: OLD, snapshotEvents: () => events }

    const first = await auto.check(session)
    assert.equal(first?.ok, true, first?.detail)
    assert.equal(first.sessionId, 'session-recovered')
    assert.equal(first.scheduleRetarget.pending, true)
    assert.equal(first.archivedOldSession, false)
    assert.equal(host.created.length, 1)
    assert.deepEqual(host.archived, [])
    assert.equal(schedule.entries.get('daily').target.sessionId, OLD)

    delete schedule.hooks.onEdit
    const second = await auto.check(session)
    assert.equal(second, undefined, 'handedOff 分支只补做改绑与归档')
    assert.equal(host.created.length, 1, '绝不因改绑重试再建会话')
    assert.equal(schedule.entries.get('daily').target.sessionId, 'session-recovered')
    assert.ok(schedule.entries.has('daily'), '重试改绑后归档 stop 不应删掉任务')
    assert.deepEqual(host.archived, [OLD])
    assert.equal(schedule.calls.edit.length, 2)
    assert.ok(host.logs.info.some((line) => line.includes('schedule retarget:')))
    assert.match(auto.lastSkip.get(OLD).reason, /already handed off.*移出活跃列表/)
  } finally { await rm(dir, { recursive: true, force: true }) }
})
