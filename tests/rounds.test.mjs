/**
 * 交接轮数（菜单 15/20/25/30/40/50）的写入与 HTTP 接口回归。
 *
 * 12-10 用户要求：默认从 15 提到 30，并让「…」菜单能直接选。
 * 关键边界（沿用项目开关写入口的原则）：
 *   · 只改 handoffRounds，不碰用户手写的其它配置；
 *   · 坏 JSON 拒绝覆盖；
 *   · 通道必须存在于 HTTP 面，前端菜单才调得到。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CONFIG_FILE, ROUNDS_CHOICES, normalizeConfig, writeHandoffRounds } from '../src/project-config.js'
import { routesFor } from '../src/index.js'

test('ROUNDS_CHOICES 含用户要的 15/20/25/30，且默认 30 在选项里', () => {
  for (const n of [15, 20, 25, 30]) assert.ok(ROUNDS_CHOICES.includes(n), `应含 ${n}`)
  assert.equal(normalizeConfig({}).handoffRounds, 30)
  assert.ok(ROUNDS_CHOICES.includes(30), '默认值必须在菜单选项里')
})

test('writeHandoffRounds：文件不存在时新建，只写 handoffRounds', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-rounds-'))
  try {
    const r = await writeHandoffRounds(dir, 20)
    assert.equal(r.created, true)
    assert.equal(r.handoffRounds, 20)
    const json = JSON.parse(await readFile(join(dir, CONFIG_FILE), 'utf8'))
    assert.deepEqual(json, { handoffRounds: 20 })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('writeHandoffRounds：保留用户手写的其它字段，只改 handoffRounds', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-rounds-'))
  try {
    await writeFile(join(dir, CONFIG_FILE), JSON.stringify({ enabled: false, archiveDir: 'my-archive', handoffRounds: 15 }))
    await writeHandoffRounds(dir, 40)
    const json = JSON.parse(await readFile(join(dir, CONFIG_FILE), 'utf8'))
    assert.equal(json.handoffRounds, 40)
    assert.equal(json.enabled, false, '用户的 enabled 不能被动')
    assert.equal(json.archiveDir, 'my-archive', '用户的归档目录不能被动')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('writeHandoffRounds：坏 JSON 拒绝覆盖（不丢用户内容）', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-rounds-'))
  try {
    const broken = '{ not json'
    await writeFile(join(dir, CONFIG_FILE), broken)
    await assert.rejects(() => writeHandoffRounds(dir, 25), /拒绝覆盖/)
    assert.equal(await readFile(join(dir, CONFIG_FILE), 'utf8'), broken, '坏文件必须原样保留')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('HTTP /config 路由存在且拒绝非数字 handoffRounds', async () => {
  const routes = routesFor({ get: () => undefined }, { info() {}, warn() {} })
  const config = routes.find((r) => r.path === '/plugins/dsh-context-bridge/config')
  assert.ok(config, '必须有 /config 路由供菜单调用')
  assert.equal(config.method, 'POST')

  const chunks = []
  const req = {
    method: 'POST',
    async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify({ handoffRounds: 'abc' })) },
  }
  let status
  const res = {
    set statusCode(v) { status = v },
    get statusCode() { return status },
    setHeader() {},
    end() {},
  }
  await config.handler(req, res)
  assert.equal(status, 400, '非数字轮数必须 400 拒绝')
})
