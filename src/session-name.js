/**
 * 「侧边栏里的会话名」—— 交接时**必须一起搬走**的那份身份。
 *
 * 字段到底叫什么（这一条是扫宿主源码确认的，不是猜的）：
 *   · 侧边栏渲染会话行用的是 **`session.title`**：
 *     `@deepseek-ai/dsh-client-ui-workspace/lib/client.js:999`
 *     `return session.blank ? "" : session.title?.trim() ?? ""`
 *     （`:1803` 同样是 `node.title || t("session.untitled")`）。宿主里**没有**
 *     `displayName` / `customName` 这两个字段 —— 用户示例里的 `session.displayName`
 *     只是示意，真实字段是 `title`。
 *   · 手动改名走 `@deepseek-ai/dsh-session-title` 的 `rename(session, title)`，
 *     它 append 一条 `session/title` 事件，`source: { kind: 'user' }`。
 *     自动生成的标题（provider 生成 / fallback 截断）source.kind 分别是
 *     `provider` / `fallback`。
 *
 * 所以「用户手动命名过」的判定只有一条可靠依据：**取最新 title 快照，看
 * source.kind === 'user'**。
 *
 * 读取顺序：
 *   1. `sessionQuery.readTitleSnapshot(sessionId)` —— 活会话/历史会话都能读，
 *      从日志 fold，最准（会话不在本进程激活时也只有它能用）；
 *   2. `sessionTitle.get(session)` —— 活会话上的同源快照（宿主没有 `current`，
 *      历史版本里这里写错成 `current` 拿不到任何东西，v0.2.0 修）；
 *   3. 都没有 → undefined（调用方回退成 session id / UUID）。
 *
 * ── 交接必须把名字写回**新会话自己**（v0.11.2 修，真实事故）───────────────
 * 以前交接只把名字登记进**会话总线**（`<项目>/.dsh-bus/names.json`），
 * 却从来没给新会话写过 `session/title`。后果是用户看到的：
 *   · 新会话在侧边栏里**没有名字** → 宿主按「第一条用户消息的前几个词」生成
 *     fallback 标题，而第一条用户消息正是交接文档，于是侧边栏出现
 *     `# 任务：给 dsh 的量化会话配一` / `# session-a1977eb3-c94b...` 这种
 *     从文档标题截出来的垃圾名（本机 `names.json` 里就躺着
 *     `"# session-784653d9-2d1d-4c3b-b1af-7e966bdfb545 (1)"` 这类历史残骸）；
 *   · 下一代交接从新会话出发时，它自己只有 fallback 标题（不是 user），
 *     拿不到「手动名」，总线注册名又退回 UUID —— 名字**一代比一代烂**。
 * 修法：建完会话、投递文档之前，直接用源会话的侧边栏名调 `rename`
 * （source.kind === 'user'），名字就钉在新会话自己身上，侧边栏第一屏就正确，
 * 下一代交接也能原样继承。写名字必须在 followup 之前 —— 宿主的 fallback 标题
 * 只在「还没有任何标题」时生成（`ensureFallback` 里有 current !== undefined 就直接返回）。
 */

import { resolve } from './ctx-services.js'

/** 总线名 / 标题的最大字符数（与 bus-names.MAX_NAME 对齐）。 */
export const MAX_NAME_CHARS = 64

/**
 * 只由「会话 id」组成的名字 —— 这种不是名字。
 * 老版本交接把 id 当标题写进日志，别让它一代一代传下去：
 *   `session-a1977eb3-ca94-40df-bdee-45dde485eaa4`
 *   `session-784653d9-2d1d-4c3b-b1af-7e966bdfb545 (1)`
 */
const SESSION_ID_ONLY = /^session-[0-9a-z]{6,}(?:-[0-9a-z]{2,})*(?:\s*[(（]\d+[)）])?$/i

/** title 快照里取「名字 + 来源」；宿主两种形态（字符串 / 快照对象）都吃。 */
function titleOf(value) {
  if (typeof value === 'string') return { title: value.trim(), kind: undefined }
  if (value === null || typeof value !== 'object') return undefined
  const title = typeof value.title === 'string' ? value.title.trim() : ''
  const kind = value.source !== null && typeof value.source === 'object' ? value.source.kind : undefined
  return { title, kind: typeof kind === 'string' ? kind : undefined }
}

/**
 * 这个 title 快照是不是「用户手动命名」。
 * @param {unknown} value 快照对象或字符串
 * @returns {boolean}
 */
export function isManualTitle(value) {
  const parsed = titleOf(value)
  if (parsed === undefined || parsed.title === '') return false
  return parsed.kind === 'user'
}

/** 任意来源的标题文本（不要求是手动命名）。 */
export function titleTextOf(value) {
  const parsed = titleOf(value)
  return parsed === undefined || parsed.title === '' ? undefined : parsed.title
}

/** 标题来源（user / provider / fallback）；字符串形态没有来源，返回 undefined。 */
export function titleKindOf(value) {
  return titleOf(value)?.kind
}

/**
 * 把一个文本洗成「能当会话名用」的样子：单行、去掉 Markdown 标题记号与引号、
 * 压掉多余空白、限长；纯会话 id 一律丢弃（返回空串）。
 *
 * 为什么要洗：交接文档的抬头是 `# <名字>`，标题快照里存的可能是带 `#` 的整行，
 * 直接 rename 会把 `# ` 也钉进侧边栏。
 *
 * @param {unknown} value 原始文本
 * @param {number} [limit] 最大字符数（码点）
 * @returns {string} 洗好的名字；空字符串表示「没有可用的名字」
 */
export function sanitizeSessionName(value, limit = MAX_NAME_CHARS) {
  const first = String(value ?? '')
    .replace(/\r/g, '')
    .split('\n')[0]
  const text = first
    .replace(/^[\s>]+/, '')
    .replace(/^#+\s*/, '')
    .replace(/^[\s*_`~\-–—·|]+/, '')
    .replace(/[\s*_`]+$/, '')
    .replace(/\s{2,}/g, ' ')
    .trim()
  const clipped = Array.from(text).slice(0, Math.max(1, limit)).join('').trim()
  if (clipped === '' || SESSION_ID_ONLY.test(clipped)) return ''
  return clipped
}

/**
 * 读一个会话的标题快照：{ title, kind }。
 * 历史会话（不在本进程激活）只能走 sessionQuery；活会话再补一层 sessionTitle.get。
 *
 * @param {object} ctx 宿主 context
 * @param {object} input
 * @param {string} input.sessionId 会话 id
 * @param {object} [input.agent] 活会话的 agent
 * @returns {Promise<{title:string, kind:string|undefined}|undefined>}
 */
export async function readSessionTitleSnapshot(ctx, { sessionId, agent }) {
  const id = String(sessionId ?? '').trim()
  if (id !== '') {
    try {
      const query = resolve(ctx, 'sessionQuery')
      if (query !== undefined && typeof query.readTitleSnapshot === 'function') {
        const observation = await query.readTitleSnapshot(id)
        // 宿主返回 { session, title }；老桩/早期版本直接返回快照，两种都吃
        const snapshot = observation !== null && typeof observation === 'object' && 'title' in observation
          ? observation.title
          : observation
        const parsed = titleOf(snapshot)
        if (parsed !== undefined && parsed.title !== '') return parsed
      }
    } catch {
      // 读不到就继续退；读标题失败不该阻断交接
    }
  }
  try {
    const titles = resolve(ctx, 'sessionTitle')
    const session = agent?.session
    if (session !== undefined && typeof titles?.get === 'function') {
      const parsed = titleOf(titles.get(session))
      if (parsed !== undefined && parsed.title !== '') return parsed
    }
  } catch {
    // 同上
  }
  return undefined
}

/**
 * 读侧边栏手动命名的会话名。没有手动命名时返回 undefined（调用方回退 UUID）。
 *
 * @param {object} ctx 宿主 context
 * @param {object} input
 * @param {string} input.sessionId 会话 id
 * @param {object} [input.agent] 活会话的 agent（能拿到 session 就走 sessionTitle.get）
 * @returns {Promise<string|undefined>}
 */
export async function readManualSessionName(ctx, { sessionId, agent }) {
  const snapshot = await readSessionTitleSnapshot(ctx, { sessionId, agent })
  return snapshot !== undefined && snapshot.kind === 'user' ? snapshot.title : undefined
}

/**
 * 交接要继承给新会话的名字。
 *
 * 顺序：手动名 → 任意来源的标题 → 总线注册名。三者都是「用户在侧边栏看得到的
 * 那个名字」的不同来源，洗完是空串（纯 id / 空）就跳过，绝不把 UUID 当名字传下去。
 *
 * @param {object} input
 * @param {string} [input.title] 源会话标题文本
 * @param {string} [input.kind] 标题来源（user / provider / fallback）
 * @param {string} [input.busName] 源会话的总线注册名
 * @param {string} [input.sessionId] 源会话 id（用来识别「标题其实就是 id」）
 * @returns {string} 名字；空字符串 = 没有可继承的名字
 */
export function inheritedNameOf({ title, kind, busName, sessionId } = {}) {
  const id = String(sessionId ?? '').trim()
  const manual = kind === 'user' ? sanitizeSessionName(title) : ''
  if (manual !== '') return manual
  for (const candidate of [sanitizeSessionName(title), sanitizeSessionName(busName)]) {
    if (candidate !== '' && candidate !== id) return candidate
  }
  return ''
}

/** 取活会话对象（rename 要求传宿主存储里那个**同一个** Session 实例）。 */
function liveSessionOf(ctx, sessionId) {
  const id = String(sessionId ?? '').trim()
  if (id === '') return undefined
  try {
    const agent = resolve(ctx, 'agents')
    const found = typeof agent?.get === 'function' ? agent.get(id) : undefined
    if (found?.session !== undefined) return found.session
  } catch {
    // 继续退
  }
  try {
    const store = resolve(ctx, 'sessions')
    const found = typeof store?.get === 'function' ? store.get(id) : undefined
    if (found !== undefined) return found
  } catch {
    // 继续退
  }
  return undefined
}

/**
 * 把名字写进**新会话自己**（`session/title` + `source.kind === 'user'`）——
 * 这就是侧边栏那一行显示的名字，也是下一代交接能继承到的那份。
 *
 * 必须在投递交接文档（followup）**之前**调用：宿主只在「会话还没有任何标题」时
 * 生成 fallback 标题，晚一步就会先被交接文档的抬头占位。
 *
 * 失败不抛：返回 { ok, name?, detail }，由调用方决定怎么提示（交接不因此中止）。
 *
 * @param {object} ctx 宿主 context
 * @param {object} input
 * @param {string} input.sessionId 新会话 id
 * @param {object} [input.session] 新会话的 Session 实例（来自 agents.create 的返回）
 * @param {string} [input.name] 要写入的名字
 * @returns {Promise<{ok:boolean, name?:string, skipped?:boolean, detail:string}>}
 */
export async function applySessionTitle(ctx, { sessionId, session, name }) {
  const wanted = sanitizeSessionName(name)
  if (wanted === '') {
    return { ok: false, skipped: true, detail: '源会话没有可继承的名字，新会话标题交给宿主生成' }
  }
  const titles = resolve(ctx, 'sessionTitle')
  if (titles === undefined || typeof titles.rename !== 'function') {
    return { ok: false, detail: '宿主未提供 sessionTitle.rename，新会话的侧边栏标题未写入' }
  }
  const target = session ?? liveSessionOf(ctx, sessionId)
  if (target === undefined) {
    return { ok: false, detail: '新会话不在本进程的会话存储里，侧边栏标题未写入' }
  }
  try {
    const snapshot = titles.rename(target, wanted)
    return {
      ok: true,
      name: titleTextOf(snapshot) ?? wanted,
      detail: `新会话侧边栏名已继承为「${titleTextOf(snapshot) ?? wanted}」`,
    }
  } catch (error) {
    return { ok: false, detail: `新会话侧边栏标题写入失败：${String(error)}` }
  }
}
