import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm, readFile, readdir } from 'node:fs/promises'
import { join, sep } from 'node:path'
import { tmpdir } from 'node:os'
import { makeSessionId, resolveProjectRoot, runHandoff, seedAndWake } from '../src/handoff-host.js'
import { readNames } from '../src/bus-names.js'
import { readHandoffRecords } from '../src/handoff-file.js'
import { applySessionTitle, inheritedNameOf, sanitizeSessionName } from '../src/session-name.js'

// 交接提示词文件默认写到 ~/.dsh/dsh-context-bridge/handoffs；测试必须指到
// 临时目录，否则每跑一次测试就往用户 home 里丢一堆 handoff-*.md。
const handoffDir = await mkdtemp(join(tmpdir(), 'bridge-handoff-'))
process.env.DSH_CONTEXT_BRIDGE_HANDOFF_DIR = handoffDir
delete process.env.DSH_CONTEXT_BRIDGE_HANDOFF_FILE_NAME
after(async () => {
  await rm(handoffDir, { recursive: true, force: true })
})

/** 一个最小可用的假宿主 ctx：只实现本插件真会用到的那几个服务。 */
function fakeCtx(overrides = {}) {
  const services = {
    logger: { info() {}, warn() {}, debug() {} },
    agents: {
      created: [],
      async create(options) {
        this.created.push(options)
        return { agent: { id: options.sessionId } }
      },
      get() {
        return undefined
      },
    },
    sessionQuery: {
      async observeSession() {
        const observation = {
          events: [
            { type: 'user/message', data: { turn: 1, message: { role: 'user', content: [{ type: 'text', text: '修一下登录' }] } } },
            {
              type: 'todo/write',
              data: { turn: 1, todos: [{ content: '改 auth', status: 'in_progress' }] },
            },
          ],
        }
        observation[Symbol.dispose] = () => {}
        return observation
      },
    },
    tokenMeter: { measure: () => ({ totalTokens: 1 }) },
    workingDirectory: { get: () => overrides.projectRoot ?? 'D:\\openclaw-data\\demo' },
    // 12-10 起项目根按「会话所属工作区」解析：默认给 session-src 一个 demo 工作区，
    // 需要「找不到项目根」的用例显式传 workspaceRegistry: undefined 关掉它。
    workspaceRegistry: {
      list: () => [{ path: overrides.projectRoot ?? 'D:\\openclaw-data\\demo', sessionIds: ['session-src'] }],
    },
    sessionTitle: { current: () => '会话标题' },
    ...overrides.services,
  }
  return {
    get(name) {
      return services[name]
    },
    ...overrides.ctx,
  }
}

test('makeSessionId 带 session- 前缀', () => {
  assert.equal(makeSessionId(() => 'abc'), 'session-abc')
})

// 回归：agents.create 绝不能带 surface 事件当种子。
// 宿主 v4 要求 surface 首家是 system/message；seed 里塞 user/message 会让新会话
// 第一次跑模型就写出「读不回来」的日志（system/message requires a protected first
// surface head），下次打开直接报会话损坏。
const SURFACE_TYPES = ['system/message', 'user/message', 'developer/message', 'assistant/message', 'tool/result']

test('runHandoff 建会话时 seed 里不放任何 surface 事件', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-seed-'))
  const created = []
  const realCtx = fakeCtx({
    projectRoot: dir,
    services: { workingDirectory: { get: () => dir }, agents: {
      async create(options) {
        created.push(options)
        return { agent: { id: options.sessionId } }
      },
      get: () => undefined,
    } },
  })
  try {
    const result = await runHandoff(realCtx, {
      sourceSessionId: 'session-src',
      projectRoot: dir,
      randomUUID: () => 'new',
      config: {},
    })
  assert.equal(created.length, 1, '应当恰好建一个新会话')
  const options = created[0]
  const seed = options.seed
  if (Array.isArray(seed)) {
    for (const event of seed) {
      assert.ok(
        !SURFACE_TYPES.includes(event && event.type),
        `seed 里不许出现 surface 事件，实际出现 ${String(event && event.type)}`,
      )
    }
  } else {
    assert.equal(seed, undefined, '不带 seed 最好')
  }
  assert.ok(!('inheritedEventCount' in options) || options.inheritedEventCount === 0,
    '没有继承事件时 inheritedEventCount 必须是 0')
  assert.notEqual(options.meta && options.meta.isSeeded, true, '空会话不是 seeded 会话')
    assert.equal(result.ok, true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('seedAndWake 目标不存在时返回 ok:false 而不是抛', async () => {
  const ctx = fakeCtx()
  const result = await seedAndWake(ctx, { sessionId: 'session-x', text: 't' })
  assert.equal(result.ok, false)
  assert.ok(result.detail.includes('未在本进程激活'))
})

test('seedAndWake 走 followup 并带 source', async () => {
  const pushed = []
  const ctx = fakeCtx({
    services: {
      agents: {
        get: () => ({
          followup(message) {
            pushed.push(message)
          },
        }),
      },
    },
  })
  const result = await seedAndWake(ctx, { sessionId: 'session-x', text: '交接正文', name: '管线维护' })
  assert.equal(result.ok, true)
  assert.equal(pushed.length, 1)
  assert.equal(pushed[0].role, 'user')
  assert.equal(pushed[0].source.origin, 'dsh-context-bridge')
  assert.equal(pushed[0].source.fromName, '管线维护')
})

test('seedAndWake 没有 followup 时退回 send 并唤醒', async () => {
  const calls = []
  const ctx = fakeCtx({
    services: {
      agents: {
        get: () => ({
          send(message, target, wake) {
            calls.push([message.role, target, wake])
          },
        }),
      },
    },
  })
  const result = await seedAndWake(ctx, { sessionId: 'session-x', text: 't' })
  assert.equal(result.ok, true)
  assert.deepEqual(calls, [['user', 'next-turn', true]])
})

test('runHandoff 建空会话并投递交接文档', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-run-'))
  const pushed = []
  const created = []
  try {
    const agents = {
      async create(options) {
        created.push(options)
        return { agent: { id: options.sessionId } }
      },
      get: (id) => {
        if (!created.some((c) => c.sessionId === id)) return undefined
        return {
          followup(message) {
            pushed.push(message)
          },
        }
      },
    }
    const ctx = fakeCtx({
      projectRoot: dir,
      services: { agents, workingDirectory: { get: () => dir } },
    })
    const result = await runHandoff(ctx, {
      sourceSessionId: 'session-src',
      agent: { session: { id: 'session-src', header: { cwd: dir } } },
      config: { todoLimit: 12, recentTurns: 3 },
      randomUUID: () => 'fixed',
    })
    assert.equal(created.length, 1, '应创建恰好一个新会话')
    const made = created[0]
    assert.equal(made.sessionId, 'session-fixed')
    assert.equal(made.seed, undefined, '不带 seed')
    assert.equal(made.meta.parentSession, 'session-src')
    assert.notEqual(made.meta.isSeeded, true, '空会话不是 seeded 会话')
    assert.equal(result.ok, true)
    assert.equal(result.sessionId, 'session-fixed')
    assert.equal(pushed.length, 1, '交接文档应被投递给新会话')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('runHandoff 建会话后把新会话 attach 进 workspace（否则侧栏项目区不显示）', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-attach-'))
  const attached = []
  try {
    const agents = {
      async create(options) {
        return { agent: { id: options.sessionId } }
      },
      get: () => undefined,
    }
    const workspace = {
      path: dir,
      sessionIds: ['session-src'],
      async attachSession(sessionId) {
        attached.push(sessionId)
      },
    }
    const registry = {
      list: () => [workspace],
    }
    const ctx = fakeCtx({
      projectRoot: dir,
      services: { agents, workingDirectory: { get: () => dir }, workspaceRegistry: registry },
    })
    const result = await runHandoff(ctx, {
      sourceSessionId: 'session-src',
      agent: { session: { id: 'session-src' } },
      config: { todoLimit: 12, recentTurns: 3 },
      randomUUID: () => 'attached-id',
    })
    assert.equal(result.ok, true)
    assert.equal(result.sessionId, 'session-attached-id')
    assert.deepEqual(attached, ['session-attached-id'], '新会话应被 attach 进 workspace')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('runHandoff 用侧边栏手动名登记总线，并把旧会话的登记摘掉（名称转移）', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-name-'))
  try {
    await mkdir(join(dir, '.dsh-bus'), { recursive: true })
    await writeFile(
      join(dir, '.dsh-bus', 'names.json'),
      JSON.stringify({ 'session-src': { name: '管线维护', at: 1 } }),
    )
    const ctx = fakeCtx({
      projectRoot: dir,
      services: {
        agents: {
          created: [],
          async create(options) {
            this.created.push(options)
            return { agent: { id: options.sessionId } }
          },
          get: () => ({ followup() {} }),
        },
        workingDirectory: { get: () => dir },
        // 侧边栏手动命名 = session/title 事件，source.kind === 'user'
        sessionQuery: {
          async observeSession() {
            const observation = {
              events: [
                {
                  type: 'user/message',
                  data: { turn: 1, message: { role: 'user', content: [{ type: 'text', text: '修一下登录' }] } },
                },
              ],
            }
            observation[Symbol.dispose] = () => {}
            return observation
          },
          async readTitleSnapshot() {
            return { session: { id: 'session-src' }, title: { title: '管线维护', source: { kind: 'user' } } }
          },
        },
      },
    })
    const result = await runHandoff(ctx, {
      sourceSessionId: 'session-src',
      agent: { session: { id: 'session-src' } },
      config: {},
      randomUUID: () => 'n1',
    })
    assert.equal(result.ok, true)
    assert.equal(result.name, '管线维护', '注册名 = 侧边栏手动名本身（不加 -handoff 后缀）')
    const finalNames = await readNames(dir)
    assert.equal(finalNames['session-src'], undefined, '旧会话的登记被摘掉（名称转移，避免同名双 owner）')
    assert.equal(finalNames['session-n1'].name, '管线维护', '新会话已接续总线注册')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('runHandoff 只有自动标题时也继承到新会话（侧边栏名不丢、也不再回退 UUID）', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-noname-'))
  try {
    await mkdir(join(dir, '.dsh-bus'), { recursive: true })
    await writeFile(
      join(dir, '.dsh-bus', 'names.json'),
      JSON.stringify({ 'session-src': { name: '管线维护', at: 1 } }),
    )
    const ctx = fakeCtx({
      projectRoot: dir,
      services: {
        agents: {
          async create(options) {
            return { agent: { id: options.sessionId } }
          },
          get: () => ({ followup() {} }),
        },
        workingDirectory: { get: () => dir },
        sessionQuery: {
          async observeSession() {
            const observation = {
              events: [
                {
                  type: 'user/message',
                  data: { turn: 1, message: { role: 'user', content: [{ type: 'text', text: '修一下登录' }] } },
                },
              ],
            }
            observation[Symbol.dispose] = () => {}
            return observation
          },
          // 自动标题（provider 生成）不算手动命名
          async readTitleSnapshot() {
            return { session: { id: 'session-src' }, title: { title: '修复登录接口', source: { kind: 'provider' } } }
          },
        },
      },
    })
    const result = await runHandoff(ctx, {
      sourceSessionId: 'session-src',
      agent: { session: { id: 'session-src' } },
      config: {},
      randomUUID: () => 'n2',
    })
    assert.equal(result.ok, true)
    // v0.11.2 起：侧边栏名就是「最新 title 快照的文本」，不看 source.kind —— 用户看到的
    // 那一行才是要保留的东西。自动标题（provider/fallback）同样继承，否则侧栏名字丢失。
    assert.equal(result.name, '修复登录接口', '继承侧边栏标题本身，而不是退回 UUID')
    assert.equal(result.inheritedName, '修复登录接口')
    const finalNames = await readNames(dir)
    assert.equal(finalNames['session-n2'].name, '修复登录接口')
    assert.equal(
      finalNames['session-src'].name,
      '管线维护',
      '名字不一致时不摘旧登记（名称转移只在「新名 = 旧名」时做）',
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('runHandoff 归档写盘失败时整体中止：不建会话、不登记总线、旧会话继续跑', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-abort-'))
  try {
    const created = []
    // 先用一个**文件**占住归档目录名 → mkdir(recursive) 必然 ENOTDIR
    await writeFile(join(dir, 'not-a-dir'), 'x', 'utf8')
    const ctx = fakeCtx({
      projectRoot: dir,
      services: {
        agents: {
          async create(options) {
            created.push(options)
            return { agent: { id: options.sessionId } }
          },
          get: () => ({ followup() {} }),
        },
        workingDirectory: { get: () => dir },
        workspaceRegistry: { list: () => [] },
      },
    })
    const result = await runHandoff(ctx, {
      sourceSessionId: 'session-src',
      agent: { session: { id: 'session-src', header: { cwd: dir } } },
      // 合法的项目根，但归档目录是一个已存在的**文件** → mkdir 必然 ENOTDIR
      config: { archiveDir: 'not-a-dir' },
      randomUUID: () => 'abort1',
    })
    assert.equal(result.ok, false)
    assert.equal(result.aborted, true)
    assert.equal(result.abortReason, 'archive')
    assert.equal(created.length, 0, '归档失败绝不允许建新会话')
    assert.ok(result.detail.includes('未建新会话'), `detail 要讲清没建：${result.detail}`)
    const names = await readNames(dir)
    assert.deepEqual(names, {}, '归档失败绝不允许登记总线')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('runHandoff 找不到项目根时明确失败，不建会话', async () => {
  const ctx = fakeCtx({ services: { workingDirectory: undefined, workspaceRegistry: undefined } })
  const result = await runHandoff(ctx, { sourceSessionId: 'session-src', agent: {}, config: {} })
  assert.equal(result.ok, false)
  assert.ok(result.detail.includes('项目'))
})

test('runHandoff agents.create 抛错时返回失败而不是崩', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-fail-'))
  try {
    const ctx = fakeCtx({
      projectRoot: dir,
      services: {
        agents: {
          async create() {
            throw new Error('boom')
          },
        },
        workingDirectory: { get: () => dir },
      },
    })
    const result = await runHandoff(ctx, {
      sourceSessionId: 's',
      agent: { session: { id: 's' } },
      projectRoot: dir,
      config: {},
    })
    assert.equal(result.ok, false)
    assert.ok(result.detail.includes('boom'), `detail 应包含原始错误，实际：${result.detail}`)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('runHandoff: agent 未激活 + workingDirectory 拿不到时，从会话持久化 header.cwd 兜底解析项目根', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-persist-cwd-'))
  const created = []
  try {
    const agents = {
      async create(options) {
        created.push(options)
        return { agent: { id: options.sessionId } }
      },
      // agent 未激活：get 永远返回 undefined —— 这正是「后台/历史会话交接失败」的场景
      get: () => undefined,
    }
    const ctx = fakeCtx({
      services: {
        agents,
        // workingDirectory 拿不到（返回 undefined），逼出会话持久化兜底
        workingDirectory: { get: () => undefined },
        sessionQuery: {
          async observeSession(sessionId) {
            const observation = {
              header: { cwd: dir },
              events: [
                { type: 'user/message', data: { turn: 1, message: { role: 'user', content: [{ type: 'text', text: '修复交接' }] } } },
              ],
            }
            observation[Symbol.dispose] = () => {}
            return observation
          },
        },
      },
    })
    const result = await runHandoff(ctx, {
      sourceSessionId: 'session-bg',
      agent: undefined,
      config: { todoLimit: 12, recentTurns: 3 },
      randomUUID: () => 'bg1',
    })
    assert.equal(result.ok, true, `应能兜底解析项目根并完成交接，实际：${result.detail}`)
    assert.equal(created.length, 1, '应创建新会话')
    assert.equal(created[0].meta.parentSession, 'session-bg')
    assert.equal(created[0].meta.cwd, dir, '新会话 meta.cwd 应来自会话持久化 header.cwd')
    assert.equal(result.sessionId, 'session-bg1')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('resolveProjectRoot：会话所属工作区优先于漂出项目的 cwd（12-10 事故回归）', async () => {
  const project = await mkdtemp(join(tmpdir(), 'bridge-ws-'))
  const drifted = join(project, '.dsh-archive')
  try {
    const ctx = fakeCtx({
      services: {
        workspaceRegistry: { list: () => [{ path: project, sessionIds: ['session-drift'] }] },
        sessionQuery: {
          async observeSession() {
            const observation = { header: { cwd: drifted }, events: [] }
            observation[Symbol.dispose] = () => {}
            return observation
          },
        },
      },
    })
    const root = await resolveProjectRoot(ctx, { session: { id: 'session-drift', header: { cwd: drifted } } }, 'session-drift')
    assert.equal(root, project, '工作区归属应当压过漂进归档目录的 cwd')
  } finally {
    await rm(project, { recursive: true, force: true })
  }
})

test('runHandoff：项目根解析成归档目录时明确中止，不建会话（防套娃）', async () => {
  const project = await mkdtemp(join(tmpdir(), 'bridge-arch-'))
  const archive = join(project, '.dsh-archive')
  const created = []
  try {
    const ctx = fakeCtx({
      services: {
        agents: {
          async create(options) {
            created.push(options)
            return { agent: { id: options.sessionId } }
          },
          get: () => undefined,
        },
        workspaceRegistry: { list: () => [{ path: archive, sessionIds: ['session-a'] }] },
        sessionQuery: {
          async observeSession() {
            const observation = { header: { cwd: archive }, events: [] }
            observation[Symbol.dispose] = () => {}
            return observation
          },
        },
      },
    })
    const result = await runHandoff(ctx, {
      sourceSessionId: 'session-a',
      agent: { session: { id: 'session-a', header: { cwd: archive } } },
      config: {},
    })
    assert.equal(result.ok, false, '归档目录当根必须中止')
    assert.ok(result.detail.includes('归档目录'), 'detail 应指明归档目录：' + result.detail)
    assert.equal(created.length, 0, '不应建新会话')
  } finally {
    await rm(project, { recursive: true, force: true })
  }
})

test('runHandoff：cwd 漂进归档目录时，交接仍锚在会话所属工作区（12-10 事故端到端）', async () => {
  const project = await mkdtemp(join(tmpdir(), 'bridge-drift-'))
  const archive = join(project, '.dsh-archive')
  const created = []
  try {
    const ctx = fakeCtx({
      services: {
        agents: {
          async create(options) {
            created.push(options)
            return { agent: { id: options.sessionId } }
          },
          get: () => undefined,
        },
        workspaceRegistry: { list: () => [{ path: project, sessionIds: ['session-drift'] }] },
        sessionQuery: {
          async observeSession() {
            const observation = {
              header: { cwd: archive },
              events: [{ type: 'user/message', data: { turn: 1, message: { role: 'user', content: [{ type: 'text', text: '继续' }] } } }],
            }
            observation[Symbol.dispose] = () => {}
            return observation
          },
        },
      },
    })
    const result = await runHandoff(ctx, {
      sourceSessionId: 'session-drift',
      agent: { session: { id: 'session-drift', header: { cwd: archive } } },
      config: {},
      randomUUID: () => 'd1',
    })
    assert.equal(result.ok, true, '应完成交接：' + result.detail)
    assert.equal(created[0].meta.cwd, project, '新会话 cwd 必须是会话所属工作区，不是漂出去的归档目录')
    assert.ok(result.archiveFile.startsWith(join(project, '.dsh-archive')), '归档应落在项目内')
    assert.ok(!result.archiveFile.includes('.dsh-archive' + sep + '.dsh-archive'), '归档不应双层套娃')
  } finally {
    await rm(project, { recursive: true, force: true })
  }
})

// ── 侧边栏会话名的继承（v0.11.2）──────────────────────────────────────────
// 事故症状：交接之后侧边栏里那一行不是原会话的名字，而是宿主按**交接文档抬头**
// 生成的 fallback 标题（"# 任务：给 dsh 的量化会话配一"、"# session-a1977eb3…"）。
// 根因：交接只把名字登记进了会话总线（.dsh-bus/names.json），从来没给新会话写过
// session/title —— 名字只活在一份插件自己的文件里，侧边栏看不到，下一代也继承不到。

function sessionTitleStub({ snapshot, calls, order }) {
  return {
    get: () => snapshot,
    rename(session, title) {
      calls.push([session && session.id, title])
      if (order !== undefined) order.push('rename')
      return { title, source: { kind: 'user' } }
    },
    current() {
      throw new Error('宿主没有 current 方法；调用它就说明退化了')
    },
  }
}

function observationStub() {
  const observation = {
    events: [
      { type: 'user/message', data: { turn: 1, message: { role: 'user', content: [{ type: 'text', text: '修一下登录' }] } } },
    ],
  }
  observation[Symbol.dispose] = () => {}
  return observation
}

test('runHandoff 把源会话的侧边栏名写进新会话标题，且写在投递交接文档之前', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-title-'))
  const calls = []
  const order = []
  try {
    const agents = {
      async create(options) {
        const session = { id: options.sessionId }
        return { agent: {
          id: options.sessionId,
          session,
          followup() { order.push('followup') },
        } }
      },
      get(id) {
        return { session: { id }, followup() { order.push('followup') } }
      },
    }
    const ctx = fakeCtx({
      projectRoot: dir,
      services: {
        agents,
        workingDirectory: { get: () => dir },
        sessionTitle: sessionTitleStub({
          snapshot: { title: '管线维护', source: { kind: 'user' } },
          calls,
          order,
        }),
        sessionQuery: {
          async observeSession() { return observationStub() },
          // 手动命名的快照：source.kind === 'user'
          async readTitleSnapshot() { return { session: { id: 'session-src' }, title: { title: '管线维护', source: { kind: 'user' } } } },
        },
      },
    })
    const result = await runHandoff(ctx, {
      sourceSessionId: 'session-src',
      agent: { session: { id: 'session-src' } },
      config: {},
      randomUUID: () => 't1',
    })
    assert.equal(result.ok, true, '交接应完成：' + result.detail)
    assert.deepEqual(calls, [['session-t1', '管线维护']], 'rename 的目标是新会话、名字是源会话的侧边栏名')
    assert.equal(result.sidebarTitle, '管线维护')
    assert.equal(result.name, '管线维护', '总线名与侧边栏名同源')
    assert.equal(order[0], 'rename', '必须先写标题再 followup：晚一步宿主就会按交接文档生成 fallback 标题')
    assert.ok(result.detail.includes('侧边栏名已继承'), 'detail 要讲清名字去哪了：' + result.detail)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('runHandoff 源会话没有任何标题时不编造名字：不调 rename，总线回落新会话 id', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-title-none-'))
  const calls = []
  try {
    const ctx = fakeCtx({
      projectRoot: dir,
      services: {
        agents: {
          async create(options) {
            return { agent: { id: options.sessionId, session: { id: options.sessionId }, followup() {} } }
          },
          get: (id) => ({ session: { id }, followup() {} }),
        },
        workingDirectory: { get: () => dir },
        sessionTitle: sessionTitleStub({ snapshot: undefined, calls }),
        sessionQuery: {
          async observeSession() { return observationStub() },
          async readTitleSnapshot() { return { session: { id: 'session-src' } } },
        },
      },
    })
    const result = await runHandoff(ctx, {
      sourceSessionId: 'session-src',
      agent: { session: { id: 'session-src' } },
      config: {},
      randomUUID: () => 't2',
    })
    assert.equal(result.ok, true, '没有名字也不该挡交接：' + result.detail)
    assert.deepEqual(calls, [], '没有名字可继承时不该写标题')
    assert.equal(result.sidebarTitle, undefined)
    assert.equal(result.inheritedName, undefined)
    assert.equal(result.name, 'session-t2', '总线照旧回落新会话 id')
    const names = await readNames(dir)
    assert.equal(names['session-t2'].name, 'session-t2')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('applySessionTitle：拿不到创建返回的 session 时，退回宿主会话存储取同一个实例', async () => {
  const renamed = []
  const session = { id: 'session-n9' }
  const ctx = {
    get(name) {
      if (name === 'sessionTitle') return { rename: (target, title) => { renamed.push([target === session, title]); return { title } } }
      if (name === 'sessions') return { get: (id) => (id === 'session-n9' ? session : undefined) }
      return undefined
    },
  }
  const result = await applySessionTitle(ctx, { sessionId: 'session-n9', name: '量化会话' })
  assert.equal(result.ok, true)
  assert.deepEqual(renamed, [[true, '量化会话']], '必须传存储里那个 Session 实例（rename 会校验同一性）')
})

test('applySessionTitle：宿主没有 sessionTitle.rename 时返回失败但不抛', async () => {
  const result = await applySessionTitle({ get: () => undefined }, { sessionId: 's', name: '名字' })
  assert.equal(result.ok, false)
  assert.ok(result.detail.includes('sessionTitle'))
})

test('sanitizeSessionName：去 Markdown 抬头、压成一行、丢弃纯会话 id、限长', () => {
  assert.equal(sanitizeSessionName('# 管线维护'), '管线维护', '不能把 # 钉进侧边栏')
  assert.equal(sanitizeSessionName('  ##  量化会话 \n第二行'), '量化会话', '只取第一行')
  assert.equal(sanitizeSessionName('> 引用来的名字'), '引用来的名字')
  assert.equal(sanitizeSessionName('session-a1977eb3-ca94-40df-bdee-45dde485eaa4'), '', '纯会话 id 不是名字')
  assert.equal(sanitizeSessionName('session-784653d9-2d1d-4c3b-b1af-7e966bdfb545 (1)'), '', 'id + (1) 也不是名字')
  assert.equal(sanitizeSessionName('   '), '')
  assert.equal(sanitizeSessionName(undefined), '')
  assert.equal(Array.from(sanitizeSessionName('名'.repeat(200))).length, 64, '限长 64')
  assert.equal(sanitizeSessionName('🐛 修复｜交接后丢名字'), '🐛 修复｜交接后丢名字', 'emoji 与全角竖线原样保留')
})

test('inheritedNameOf：手动名 > 任意标题 > 总线名，且绝不把会话 id 当名字', () => {
  assert.equal(inheritedNameOf({ title: '管线维护', kind: 'user', busName: '别的名字', sessionId: 'session-src' }), '管线维护')
  assert.equal(inheritedNameOf({ title: '修复登录接口', kind: 'provider', busName: '', sessionId: 'session-src' }), '修复登录接口')
  assert.equal(inheritedNameOf({ title: '', kind: undefined, busName: '管线维护', sessionId: 'session-src' }), '管线维护')
  assert.equal(inheritedNameOf({ title: 'session-src', kind: 'fallback', busName: '', sessionId: 'session-src' }), '', '标题就是 id 时不算名字')
  assert.equal(inheritedNameOf({}), '')
})
