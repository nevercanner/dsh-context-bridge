import test from 'node:test'
import assert from 'node:assert/strict'
import { attachToWorkspace, resolveProjectRoot } from '../src/handoff-host.js'

function ctxWith(services) {
  return { get: (name) => services[name] }
}

/**
 *回归：2026-12-28「同项目交接被挂进临时工作区」。
 * 宿主 v3 的 Workspace 没有 path 字段，attachSession 也不校验 cwd，
 * 所以必须先按默认环境主目录精确解析，再 attach 唯一命中的工作区。
 */
test('attachToWorkspace 按主目录精确命中 dsh-plugins，不挂到排在前面的临时工作区', async () => {
  const attached = []
  const temp = {
    id: 'ws-temp',
    title: '临时',
    defaultEnvironmentId: 'env-temp',
    async attachSession(id) {
      attached.push(['temp', id])
    },
  }
  const project = {
    id: 'ws-project',
    title: 'dsh-plugins',
    defaultEnvironmentId: 'env-project',
    async attachSession(id) {
      attached.push(['project', id])
    },
  }
  const registry = {
    list: () => [temp, project],
    environments: {
      mainDirectory: (id) => ({ 'env-temp': 'D:\\桌面\\临时', 'env-project': 'D:\\dsh-plugins' })[id],
    },
    async findByMainDirectory(path) {
      return path === 'D:\\dsh-plugins' ? [project] : []
    },
  }
  await attachToWorkspace(ctxWith({ workspaceRegistry: registry }), 'session-new', 'D:\\dsh-plugins', 'session-old')
  assert.deepEqual(attached, [['project', 'session-new']])
})

test('attachToWorkspace 找不到主目录匹配的工作区时一个都不挂（禁止遍历盲试）', async () => {
  const attached = []
  const makeWorkspace = (id) => ({
    id,
    async attachSession(sessionId) {
      attached.push([id, sessionId])
    },
  })
  const registry = {
    list: () => [makeWorkspace('ws-temp'), makeWorkspace('ws-project')],
    async findByMainDirectory() {
      return []
    },
  }
  await attachToWorkspace(ctxWith({ workspaceRegistry: registry }), 'session-new', 'D:\\dsh-plugins', 'session-old')
  assert.deepEqual(attached, [])
})

test('attachToWorkspace 多工作区共享同一主目录时优先源会话所属的工作区', async () => {
  const attached = []
  const makeWorkspace = (id, sessionIds) => ({
    id,
    sessionIds,
    async attachSession(sessionId) {
      attached.push([id, sessionId])
    },
  })
  const first = makeWorkspace('ws-first', [])
  const owner = makeWorkspace('ws-owner', ['session-old'])
  const registry = {
    async findByMainDirectory() {
      return [first, owner]
    },
    resolveBySession: (id) => (id === 'session-old' ? owner : undefined),
  }
  await attachToWorkspace(ctxWith({ workspaceRegistry: registry }), 'session-new', 'D:\\dsh-plugins', 'session-old')
  assert.deepEqual(attached, [['ws-owner', 'session-new']])
})

test('attachToWorkspace 支持只有 resolveByPath 的宿主', async () => {
  const attached = []
  const target = {
    id: 'ws-project',
    async attachSession(sessionId) {
      attached.push(sessionId)
    },
  }
  const registry = {
    async resolveByPath(path) {
      return path === 'D:\\dsh-plugins' ? target : undefined
    },
  }
  await attachToWorkspace(ctxWith({ workspaceRegistry: registry }), 'session-new', 'D:\\dsh-plugins')
  assert.deepEqual(attached, ['session-new'])
})

test('attachToWorkspace 兼容旧宿主 list() + workspace.path', async () => {
  const attached = []
  const target = {
    path: 'D:\\dsh-plugins',
    async attachSession(sessionId) {
      attached.push(sessionId)
    },
  }
  const registry = {
    list: () => [{ path: 'D:\\桌面\\临时' }, target],
  }
  await attachToWorkspace(ctxWith({ workspaceRegistry: registry }), 'session-new', 'D:\\dsh-plugins\\')
  assert.deepEqual(attached, ['session-new'])
})

test('resolveProjectRoot 从 v3 resolveBySession + environments.mainDirectory 取根，不受 cwd 漂移影响', async () => {
  const project = { id: 'ws-project', defaultEnvironmentId: 'env-project', sessionIds: ['session-old'] }
  const registry = {
    resolveBySession: (id) => (id === 'session-old' ? project : undefined),
    environments: { mainDirectory: (env) => (env === 'env-project' ? 'D:\\dsh-plugins' : undefined) },
  }
  const ctx = ctxWith({ workspaceRegistry: registry })
  const root = await resolveProjectRoot(ctx, { session: { header: { cwd: 'D:\\dsh-plugins\\.dsh-archive' } } }, 'session-old')
  assert.equal(root, 'D:\\dsh-plugins')
})
