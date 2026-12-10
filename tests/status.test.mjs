import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, readFile, rm, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { routesFor } from '../src/index.js'
import { recordHandoffFile } from '../src/handoff-file.js'

// 交接提示词台账指到临时目录（同 handoff-file.test.mjs 的口径，不污染 home）
const handoffDir = await mkdtemp(join(tmpdir(), 'bridge-status-'))
process.env.DSH_CONTEXT_BRIDGE_HANDOFF_DIR = handoffDir
after(async () => { await rm(handoffDir, { recursive: true, force: true }) })

function fakeRes() {
  return {
    statusCode: 0,
    headers: {},
    setHeader(key, value) { this.headers[key] = value },
    body: null,
    end(body) { this.body = body },
  }
}

const turnsOf = (n) => Array.from({ length: n }, (_, i) => ({ type: 'turn/start', data: { turn: i + 1 } }))

/** 跑一次 status 路由；parentSession 传 null = 不是交接产物；events 喂轮次。 */
async function statusOf({ parentSession = null, events = [], config = {} } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-status-proj-'))
  await writeFile(join(dir, '.dsh-bridge.json'), JSON.stringify({ enabled: true, autoHandoff: true, handoffRounds: 15, ...config }))
  const agent = { session: { meta: parentSession ? { parentSession } : {}, snapshotEvents: () => events } }
  const ctx = { get: (name) => (name === 'agents' ? { get: () => agent } : undefined) }
  const routes = routesFor(ctx, { info() {}, warn() {}, debug() {} })
  const route = routes.find((r) => r.path === '/plugins/dsh-context-bridge/status')
  const res = fakeRes()
  await route.handler({ url: `/plugins/dsh-context-bridge/status?session=session-x&project=${encodeURIComponent(dir)}` }, res)
  await rm(dir, { recursive: true, force: true })
  return JSON.parse(res.body)
}

test('status：交接后的新会话 → handoffState=continued，带父会话', async () => {
  const body = await statusOf({ parentSession: 'session-parent-abcd1234', events: turnsOf(3) })
  assert.equal(body.handoffState, 'continued')
  assert.equal(body.parentSession, 'session-parent-abcd1234')
})

test('status：源会话未到阈值 → handoffState=armed（还剩 N 轮）', async () => {
  const body = await statusOf({ events: turnsOf(3) })
  assert.equal(body.handoffState, 'armed')
  assert.equal(body.rounds, 3)
  assert.equal(body.parentSession, null)
})

test('status：手动模式 → handoffState=idle', async () => {
  const body = await statusOf({ events: turnsOf(20), config: { autoHandoff: false } })
  assert.equal(body.handoffState, 'idle')
})

test('status：台账里有交接记录 → handoffLastAt/handoffLastFile 一起带出', async () => {
  const file = join(handoffDir, 'handoff-20250107-153012-parent.md')
  await writeFile(file, '# 交接提示词\n', 'utf8')
  await recordHandoffFile({ dir: handoffDir, entry: { at: '2025-01-07T07:30:12.000Z', file } })
  const body = await statusOf({ events: turnsOf(1) })
  assert.equal(body.handoffLastFile, file)
  assert.equal(body.handoffLastAt, '2025-01-07T07:30:12.000Z')
})


test('config 路由：POST 改轮次并回读 status', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-status-config-'))
  try {
    await writeFile(join(dir, '.dsh-bridge.json'), JSON.stringify({ enabled: true, autoHandoff: true, handoffRounds: 30 }))
    const ctx = { get: (key) => (key === 'agents' ? new Map() : undefined) }
    const routes = routesFor(ctx, {})
    const post = routes.find((r) => r.path === '/plugins/dsh-context-bridge/config')
    let code
    const body = await new Promise((resolve, reject) => {
      post.handler(
        { method: 'POST', url: '/plugins/dsh-context-bridge/config', async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify({ project: dir, handoffRounds: 25 })) } },
        { setHeader() {}, end(value) { resolve(JSON.parse(value)) }, set statusCode(v) { code = v } },
      ).catch(reject)
    })
    assert.equal(code, 200)
    assert.equal(body.handoffRounds, 25)
    const raw = JSON.parse(await readFile(join(dir, '.dsh-bridge.json'), 'utf8'))
    assert.equal(raw.handoffRounds, 25)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
