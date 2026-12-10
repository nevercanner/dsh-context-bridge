/**
 * Client 半的执行冒烟 —— 真实跑一遍 factory + apply。
 *
 * 为什么需要它：client-safety.test.mjs 只做静态字符串扫描，抓不到
 * 「factory 执行即抛」这类运行时故障（12-10 排查菜单消失时，实际
 * 靠这个冒烟确认 client.js 结构完好）。这里用最小 stub 真实执行：
 * window.__ModuleLoader__ 捕获 factory → 喂假 react → apply 假 ctx
 * （slots + uiWorkspace）→ 断言 slot 注册发生、apply 不抛。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const clientPath = join(here, '..', 'src', 'ui', 'client.js')

test('client 半 factory + apply 真实执行不抛，slot 完成注册', async () => {
  const factoryHolder = {}
  globalThis.window = {
    __ModuleLoader__: {
      load(def) { factoryHolder.factory = def.factory },
    },
  }
  const reactStub = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useState: (init) => [init, () => {}],
    useEffect: () => {},
    useMemo: (fn) => fn(),
  }
  const requireStub = (name) => {
    if (name === 'react') return reactStub
    throw new Error('unexpected require: ' + name)
  }

  const source = readFileSync(clientPath, 'utf8')
  await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'))
  assert.equal(typeof factoryHolder.factory, 'function', 'factory 必须被 ModuleLoader 捕获')

  const api = factoryHolder.factory(requireStub)
  assert.equal(typeof api?.apply, 'function', 'factory 必须返回 apply')

  const registered = []
  const ctx = {
    slots: {
      inject: (name, reg) => { registered.push(name); reg() },
      register: (opts) => registered.push(opts.name),
    },
    uiWorkspace: { openSession: () => {} },
  }
  globalThis.document = {
    body: {},
    addEventListener: () => {},
    createElement: () => ({
      style: {}, setAttribute() {}, append() {}, addEventListener() {},
      querySelector: () => null, querySelectorAll: () => [],
    }),
    querySelector: () => null,
  }
  globalThis.MutationObserver = class {
    constructor(cb) { this.cb = cb }
    observe() {}
  }

  assert.doesNotThrow(() => api.apply(ctx), 'apply 不得抛（DOM 兜底与 slot 注册都必须活着）')
  assert.ok(registered.includes('sidebar.workspaces.session.menu.item'), '会话行菜单 slot 必须注册')
  assert.ok(registered.includes('sidebar.panellist'), '侧栏面板图标 slot 必须注册')
})
