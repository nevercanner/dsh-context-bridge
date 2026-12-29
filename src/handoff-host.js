/**
 * 交接执行器 —— host 半的核心，全部依赖从宿主 ctx 解析，没有静态 import。
 *
 * 为什么没有静态 import：本插件以 `link:` 本地包安装，宿主加载器解析
 * `@deepseek-ai/*` 的范围与插件自身不同；静态 import 会在某些 profile 下
 * 直接 import 失败，整个 entry 变 `failed`（dsh-session-send 在 2026-11-08 踩过）。
 * 所以一律走 ctx 上的服务和 `ctx.loader.internal.import`。
 *
 * 流程：
 *   1. 读源会话的事件（sessionQuery.observeSession，只读，不激活）
 *   2. 用 handoff.js 的纯函数拼出交接文档
 *   3. `agents.create({ sessionId, meta })` 建一个**空**会话（不带 seed，见下）
 *   4. （可选）给新会话起一个继承自总线的名字
 *   5. 把交接文档作为**第一轮用户消息**推进去（followup → 宿主写 user/message），唤醒它继续干活
 *
 * 为什么 seed 里不能放 user/message（v0.1.4 修）：
 *   宿主 v4 日志要求 surface 的**首个**节点必须是 `system/message`（受保护头），
 *   dsh-session-format-v3-to-v4 `foldSurface`：surface 非空且没有受保护头时再来一条
 *   `system/message` 就抛 SessionFormatError。把交接文档当 seed 写进 seq 0，等于让
 *   user/message 占了 surface 头，于是这条会话**第一次跑模型就把日志写成读不回来的形状**，
 *   下次打开报 `system/message requires a protected first surface head`。
 *   合规做法只有一条：交接文档交给 followup，宿主会把它排在第一轮 system/message 之后。
 */

import { dirname } from 'node:path'
import { readNames, nameIndex, nameOf, pickFreeName, writeName } from './bus-names.js'
import {
  buildHandoff,
  digestSummary,
  latestCompactionSummary,
  lastAssistantConclusion,
  lastUserRequest,
  recentTurns,
  todosFromEvents,
  toolTrail,
  userRequests,
} from './handoff.js'
import { localDigest, promptMaterial } from './digest.js'
import { salientFacts } from './salient.js'
import { modelDigest } from './summarizer.js'
import { generateHandoffPromptFile, handoffFileSection } from './handoff-prompt.js'
import { countTurns, hasRunningTurn } from './rounds.js'
import { archiveDirFor, writeContextArchive } from './archive.js'
import { resolve } from './ctx-services.js'
import { applySessionTitle, inheritedNameOf, readSessionTitleSnapshot, titleTextOf } from './session-name.js'
import { rebindScheduleTargets } from './schedule-retarget.js'

/** 生成一个 session id（与宿主同款前缀，避免 UI 认不出）。 */
export function makeSessionId(randomUUID) {
  return `session-${randomUUID()}`
}

/**
 * 读一个会话的观察（只读）：返回 { events, header }。
 * header 携带项目根（observation.header.cwd）——宿主 api-session-controller 就
 * 是用它拿不回当前激活 agent 的会话 cwd（lib/index.js: 若
 * observation.header.cwd === void 0 判定为会话不存在）。
 * 宿主没有 sessionQuery 时返回 undefined。
 */
export async function readSessionObservation(ctx, sessionId) {
  const query = resolve(ctx, 'sessionQuery')
  if (query === undefined || typeof query.observeSession !== 'function') return undefined
  const observation = await query.observeSession(sessionId)
  if (observation === undefined || observation === null) return undefined
  try {
    const header =
      observation && typeof observation === 'object' && 'header' in observation ? observation.header : undefined
    return {
      events: Array.isArray(observation.events) ? observation.events : undefined,
      header: header && typeof header === 'object' ? header : undefined,
    }
  } finally {
    // observation 是租约，用完必须释放；没有 dispose 就跳过（只读观察不持有资源）
    if (typeof observation[Symbol.dispose] === 'function') observation[Symbol.dispose]()
  }
}

/** 读一个会话的完整事件（只读）。宿主没有 sessionQuery 时返回 undefined。 */
export async function readEvents(ctx, sessionId) {
  const observation = await readSessionObservation(ctx, sessionId)
  return observation === undefined ? undefined : observation.events
}

/**
 * 读一个会话的**完整快照**（归档用）：{ header, inheritedEventCount, events }。
 *
 * 为什么优先 `sessionQuery.readSession`：
 *   它返回宿主落盘/内存里的完整原始事件流（含 system/message 系统提示、
 *   user/assistant 历史、tool/result 调用记录），也正是 shell 里 `dsh session`
 *   类工具读的那份 —— 归档要「完整」，就不能拿 observeSession 的增量视图凑。
 *   `readSession` 不存在（老宿主 / 测试桩）时退 observeSession，拿到的照样是
 *   原始事件，只是没有 inheritedEventCount。
 */
export async function readSessionSnapshot(ctx, sessionId) {
  const query = resolve(ctx, 'sessionQuery')
  if (query !== undefined && typeof query.readSession === 'function') {
    try {
      const read = await query.readSession(sessionId)
      if (read !== undefined && read !== null && typeof read === 'object') {
        return {
          header: read.session !== null && typeof read.session === 'object' ? read.session : undefined,
          inheritedEventCount: typeof read.inheritedEventCount === 'number' ? read.inheritedEventCount : 0,
          events: Array.isArray(read.events) ? read.events : [],
        }
      }
    } catch {
      // 日志坏/会话不存在 → 退到只读观察，至少留下能留的部分
    }
  }
  const observation = await readSessionObservation(ctx, sessionId)
  return {
    header: observation?.header,
    inheritedEventCount: 0,
    events: observation?.events ?? [],
  }
}

/**
 * 把新会话 attach 进宿主 workspace，让侧栏项目区能列出它。
 * 宿主在常规「新建会话」路径（api-session-controller）里会调
 * workspace.attachSession；但我们走 agents.create 直建，宿主不会自动挂载，
 * 必须自己补这一步。找不到匹配的 workspace 或宿主没暴露该服务时忽略 ——
 * 会话本身已建好，不影响交接，只影响侧栏可见性。
 *
 * 2026-12-28 事故：宿主 workspace 域升到 v3 后，Workspace 不再有 `path` 字段
 * （目录在 environments 表，由 defaultEnvironmentId 指向），且 attachSession
 * 不再校验会话 cwd —— 它只记账 id。旧实现精确匹配 `workspace.path` 必然失败，
 * 于是遍历所有工作区逐个 attach，第一个（最新的「临时」工作区）就接走了新会话，
 * 造成同项目交接被挂到别的侧栏项目下。现在必须先按目录精确解析出唯一工作区，
 * 找不到就放弃，绝不遍历盲试。
 */
/** 目录可比键：宿主存的是 realpath 物理路径，这里做最小归一（尾斜杠 / Windows 大小写）。 */
function pathKey(dir) {
  if (typeof dir !== 'string') return ''
  const trimmed = dir.trim().replace(/[\\/]+$/, '')
  return trimmed === '' ? '' : process.platform === 'win32' ? trimmed.toLowerCase() : trimmed
}

/** 取工作区的主目录：v3 走 defaultEnvironmentId → environments.mainDirectory，兼容旧版 workspace.path。 */
function workspaceDirectoryOf(registry, workspace) {
  const environments = registry?.environments
  if (workspace?.defaultEnvironmentId !== undefined && typeof environments?.mainDirectory === 'function') {
    try {
      const dir = environments.mainDirectory(workspace.defaultEnvironmentId)
      if (typeof dir === 'string' && dir.trim() !== '') return dir
    } catch {
      // 环境记录缺失时退到旧字段
    }
  }
  return typeof workspace?.path === 'string' ? workspace.path : undefined
}

/** 按目录精确解析目标工作区；多个工作区共享同一主目录时优先源会话所属的那个。 */
async function findTargetWorkspace(ctx, registry, projectRoot, sourceSessionId) {
  const key = pathKey(projectRoot)
  if (key === '') return undefined
  let matches = []
  if (typeof registry.findByMainDirectory === 'function') {
    matches = Array.from((await registry.findByMainDirectory(projectRoot)) ?? [])
  } else if (typeof registry.resolveByPath === 'function') {
    const hit = await registry.resolveByPath(projectRoot)
    if (hit !== undefined) matches = [hit]
  } else {
    // 兼容旧宿主 / 测试桩：list() 后逐个读实际主目录做精确匹配
    const list =
      typeof registry.list === 'function'
        ? registry.list()
        : typeof registry.entries === 'function'
          ? Array.from(registry.entries().values())
          : []
    matches = list.filter((workspace) => pathKey(workspaceDirectoryOf(registry, workspace)) === key)
  }
  if (matches.length === 0) return undefined
  if (matches.length > 1 && typeof sourceSessionId === 'string' && sourceSessionId !== '') {
    const owner =
      typeof registry.resolveBySession === 'function'
        ? registry.resolveBySession(sourceSessionId)
        : matches.find((workspace) => Array.isArray(workspace?.sessionIds) && workspace.sessionIds.includes(sourceSessionId))
    if (owner !== undefined && matches.some((workspace) => workspace === owner || workspace?.id === owner?.id)) {
      return owner
    }
  }
  return matches[0]
}

export async function attachToWorkspace(ctx, sessionId, projectRoot, sourceSessionId) {
  try {
    const registry = resolve(ctx, 'workspaceRegistry')
    if (registry === undefined) return
    const workspace = await findTargetWorkspace(ctx, registry, projectRoot, sourceSessionId)
    if (workspace === undefined || typeof workspace.attachSession !== 'function') return
    await workspace.attachSession(sessionId)
  } catch {
    // attach 失败不阻断交接：会话已创建，不影响交接本身，只影响侧栏可见性
  }
}

/** 从某个来源（requestHeader.config / AgentOptions / 部署默认）取出一条可用的模型路由。 */
function routeOf(source) {
  if (source === undefined || source === null) return undefined
  const provider = typeof source.provider === 'string' ? source.provider.trim() : ''
  const model = typeof source.model === 'string' ? source.model.trim() : ''
  if (provider === '' || model === '') return undefined
  const route = { provider, model }
  if (typeof source.reasoningEffort === 'string' && source.reasoningEffort.trim() !== '') {
    route.reasoningEffort = source.reasoningEffort
  }
  return route
}

/**
 * 新会话必须自带模型路由。
 *
 * 宿主 `AgentLoop.prepareRequest()` 用 `AgentOptions.provider/model` 做 `agent/request`
 * waterfall 的种子；两个都空就直接抛
 * `agent "<id>" has no provider/model: set AgentOptions.provider and AgentOptions.model`，
 * 界面上表现为「本轮运行失败」—— 而这一步发生在建会话成功之后，所以只看到红字，
 * 看不到任何交接内容。（2026-11-11 事故：交接出的新会话一点就报这个。）
 *
 * 解析顺序：
 *   1. 源会话最近一次实际请求用的路由（用户在会话里换过模型时，这个才是准的）
 *   2. 源 agent 创建时的 AgentOptions
 *   3. 部署默认模型 —— 界面里「新建会话」走的也是这条（api-session-controller.agentOptions）
 *
 * @returns {{provider:string, model:string, reasoningEffort?:string}|undefined}
 */
export function resolveAgentOptions(ctx, agent) {
  try {
    const config = agent?.session?.requestHeader?.()?.config
    const fromHeader = routeOf(config)
    if (fromHeader !== undefined) return fromHeader
  } catch {
    // requestHeader 抛就继续退
  }
  try {
    const fromOptions = routeOf(agent?.options)
    if (fromOptions !== undefined) return fromOptions
  } catch {
    // 继续退
  }
  try {
    const defaults = resolve(ctx, 'agentDefaultModel')
    const current = typeof defaults?.currentSelection === 'function' ? defaults.currentSelection() : undefined
    const fromDefaults = routeOf(current)
    if (fromDefaults !== undefined) return fromDefaults
  } catch {
    // 继续退
  }
  return undefined
}

/**
 * 解析当前会话所属项目根：会话所属工作区 > 会话持久化 header.cwd。
 *
 * 早先第一顺位是 `workingDirectory.get()` —— 它返回会话**当前** cwd。
 * 2026-12-10 事故：会话 cwd 被漂移进 `.dsh-archive`（模型自己调了
 * working_directory），交接把漂出去的目录当项目根：归档双层套娃、
 * 新会话 cwd 也写漂出去的目录、宿主为它新建一个以归档目录命名的工作区，
 * 之后每次交接都从漂出去的根出发 —— 代际自我延续，交接产物整个跑出项目。
 * 工作区归属是会话**创建时**锚定的，cwd 漂移不改变它，所以排第一。
 */
export async function resolveProjectRoot(ctx, agent, sessionId) {
  // ① 会话所属工作区（创建时锚定；cwd 漂移不影响归属）
  try {
    const registry = resolve(ctx, 'workspaceRegistry')
    const id =
      typeof sessionId === 'string' && sessionId.trim() !== ''
        ? sessionId.trim()
        : typeof agent?.session?.id === 'string'
          ? agent.session.id
          : ''
    if (id !== '') {
      // v3 宿主用 resolveBySession + environments.mainDirectory；旧宿主退到 list() + path
      const hit =
        typeof registry?.resolveBySession === 'function'
          ? registry.resolveBySession(id)
          : typeof registry?.list === 'function'
            ? registry.list().find((workspace) => Array.isArray(workspace?.sessionIds) && workspace.sessionIds.includes(id))
            : undefined
      const dir = workspaceDirectoryOf(registry, hit)
      if (typeof dir === 'string' && dir.trim() !== '') return dir
    }
  } catch {
    // 继续退
  }
  // ② 会话持久化头的 cwd（sessionQuery.observeSession —— 后台/非激活会话也能取到）
  const cwd = agent?.session?.header?.cwd
  if (typeof cwd === 'string' && cwd.trim() !== '') return cwd
  if (typeof sessionId === 'string' && sessionId.trim() !== '') {
    try {
      const observation = await readSessionObservation(ctx, sessionId)
      const persistedCwd = observation?.header?.cwd
      if (typeof persistedCwd === 'string' && persistedCwd.trim() !== '') return persistedCwd
    } catch {
      // 兜底失败就算了，返回 undefined 由上层提示「无法确定项目」
    }
  }
  return undefined
}

/**
 * 源会话标题（有就带进交接文档，便于溯源）。
 *
 * v0.2.0 修：这里以前调 `sessionTitle.current(session)` —— 宿主的 SessionTitleService
 * 根本没有 `current` 方法（它只有 get / rename / refresh），所以标题**永远是
 * undefined**，交接文档里那一行一直是空的。现在走 `get(session)`，返回值可能是
 * 字符串，也可能是 `{ title, source }` 快照（两种都吃）。
 */
export function sessionTitleOf(ctx, agent) {
  try {
    const titles = resolve(ctx, 'sessionTitle')
    const session = agent?.session
    if (session === undefined || typeof titles?.get !== 'function') return undefined
    return titleTextOf(titles.get(session))
  } catch {
    // 没有标题服务就算了
  }
  return undefined
}

/**
 * 组装交接文档所需的事实。
 *
 * 这里多做一步**本地摘要**（digest.localDigest）：把待办、压缩摘要、关键事实、
 * 最近几轮压成「一句话主线 / 做到哪 / 下一步 / 注意事项」四块。
 * 之所以默认走本地规则而不是模型：交接发生在宿主 turn/end 的同步事件链里，
 * 现场插一次网络请求会把整条事件链挂住；模型摘要只在 `summarizer.mode: "llm"`
 * 时由 runHandoff 额外补一层（见那里的说明）。
 *
 * `events` 同时作为 `currentEvents` 透传下去：buildHandoff 需要它算归档里的
 * 事件定位锚点（events[#N]），以及在没有 facts 时自己补一次提取。
 */
export async function collectHandoffInput(ctx, { sessionId, agent, projectRoot, recentTurnCount = 3 }) {
  const events = (await readEvents(ctx, sessionId)) ?? []
  const names = projectRoot === undefined ? {} : await readNames(projectRoot)
  const todos = todosFromEvents(events)
  const summaryLines = digestSummary(latestCompactionSummary(events))
  const recent = recentTurns(events, recentTurnCount)
  const requests = userRequests(events, { limit: 3 })
  // 最后一轮用户要求原文：单独取，不压换行、不摘要。
  // 这是新会话最高优先级的输入 —— 摘要可能漏字，原文不会。
  const lastRequestRaw = lastUserRequest(events)
  // 下面两项是「文档不空」的保险：待办（tool-todo）和摘要（compaction）
  // 在本机默认都没启用，只有原始要求与工具轨迹一定存在。
  const trail = toolTrail(events)
  const facts = salientFacts(events)
  // 侧边栏名：优先 sessionQuery.readTitleSnapshot（后台/历史会话也读得到），
  // 再退活会话的 sessionTitle.get。交接要把它搬给新会话，所以这里必须拿到「真实的那个名字」。
  const titleSnapshot = (await readSessionTitleSnapshot(ctx, { sessionId, agent })) ?? {
    title: sessionTitleOf(ctx, agent) ?? '',
    kind: undefined,
  }
  return {
    projectRoot: projectRoot ?? '',
    title: titleSnapshot.title,
    titleKind: titleSnapshot.kind,
    sourceSessionId: sessionId,
    busName: nameOf(names, sessionId) ?? '',
    todos,
    summaryLines,
    recent,
    requests,
    lastRequestRaw,
    // 最后一轮的最终回复：交接点就是 turn/end，它已经落盘了，必须带过去
    conclusion: lastAssistantConclusion(events),
    toolTrail: trail,
    turnCount: countTurns(events),
    eventCount: events.length,
    // ↓ 新增：压缩后的关键事实 + 本地摘要 + 原始事件（给 buildHandoff 算锚点用）
    facts,
    digest: localDigest({ title: titleSnapshot.title ?? '', requests, lastRequestRaw, todos, summaryLines, facts, recent }),
    currentEvents: events,
  }
}

/**
 * 把交接文档推进新会话并唤醒它。
 * 失败不抛：返回 { ok, detail }，由调用方决定怎么提示。
 */
export async function seedAndWake(ctx, { sessionId, text, name }) {
  const agents = resolve(ctx, 'agents')
  const agent = typeof agents?.get === 'function' ? agents.get(sessionId) : undefined
  if (agent === undefined) return { ok: false, detail: '新会话未在本进程激活，文档已写入但未唤醒' }
  try {
    const message = {
      id: `bridge-${Date.now().toString(36)}`,
      role: 'user',
      content: [{ type: 'text', text }],
      source: { kind: 'user', origin: 'dsh-context-bridge', ...(name === undefined ? {} : { fromName: name }) },
    }
    if (typeof agent.followup === 'function') agent.followup(message)
    else if (typeof agent.send === 'function') agent.send(message, 'next-turn', true)
    else return { ok: false, detail: '目标 agent 没有 followup/send，无法投递交接文档' }
    return { ok: true, detail: '交接文档已作为下一轮投入，目标会话已被唤醒' }
  } catch (error) {
    return { ok: false, detail: `投递交接文档失败：${String(error)}` }
  }
}

/**
 * 把新会话登记进项目名册（会话总线）。
 *
 * 走的是与总线 dsh_bus_register 工具同一份写入（registry/names.js 的
 * writeName：写 `<project>/.dsh-bus/names.json`，原子 tmp+rename）。
 *
 * 命名规则（验收要求）：
 *   1. 有可继承的名字（源会话的侧边栏标题 —— 手动名优先，其次自动标题；
 *      再其次源会话的总线注册名，见 session-name.js 的 inheritedNameOf）→
 *      新会话直接用**这个名字本身**注册：源会话的登记若也是这个名字，先摘掉它
 *      （名称转移，避免同名双 owner 让 `dsh_bus_send` 歧义），再登记给新会话；
 *   2. 没有可继承的名字 → 回退成**新会话自己的 id（UUID）**，注册照常；
 *   3. 名字已被**别的**会话占用（用户给两个会话起了同名）→ 退让成 `<名>-2`，
 *      绝不覆盖别人的登记。
 *
 * @returns {Promise<{ok:boolean, name?:string, detail:string}>}
 */
export async function registerBusName({ projectRoot, oldSessionId, newSessionId, manualName }) {
  const manual = typeof manualName === 'string' ? manualName.trim() : ''
  try {
    let names = await readNames(projectRoot)
    const oldName = nameOf(names, oldSessionId)
    if (manual !== '' && oldName !== undefined && oldName === manual) {
      // 名称转移：先摘掉旧会话，让这个名字空出来（否则 pickFreeName 会加 -2）
      names = await writeName(projectRoot, oldSessionId, '')
    }
    const name = pickFreeName({
      index: nameIndex(names),
      base: manual !== '' ? manual : newSessionId,
      sessionId: newSessionId,
    })
    if (name === '') throw new Error('无法为新会话生成注册名')
    await writeName(projectRoot, newSessionId, name)
    return {
      ok: true,
      name,
      detail: manual !== ''
        ? `已在会话总线用侧边栏名「${name}」登记新会话`
        : `源会话没有可继承的名字，已在会话总线用会话 id「${name}」登记`,
    }
  } catch (error) {
    return { ok: false, detail: `总线登记失败：${String(error)}` }
  }
}

/**
 * 把旧会话从活跃列表里摘掉（宿主侧「归档」= 隐藏，不是删文件）。
 *
 * 宿主 `workspaceRegistry.archiveSession(id)`：写入 archivedSessionIds，
 * 侧栏所有分组表面都不再列出它（侧栏「全部会话 — 显示已归档」里还能找回）。
 * 会话还有活（正在跑一轮）时它会抛 WorkspaceActiveSessionError —— 交接本来
 * 就该让旧会话停下来，所以第二次带 `{ stopActivity: true }` 重试，由宿主
 * 通知各 provider（agent 取消本轮、jobs 杀子进程）停掉它。
 *
 * 为什么要 archive 而不是只写归档文件：会话文件仍在磁盘、仍会被 resume，
 * 光有 JSON 归档并不能让「旧会话不出现在活跃列表」成立。
 */
export async function archiveOldSession(ctx, sessionId) {
  const registry = resolve(ctx, 'workspaceRegistry')
  if (registry === undefined || typeof registry.archiveSession !== 'function') {
    return { ok: false, detail: '宿主未提供 workspaceRegistry.archiveSession，旧会话未从活跃列表移除' }
  }
  try {
    await registry.archiveSession(sessionId)
    return { ok: true, detail: '旧会话已从活跃列表归档' }
  } catch {
    // 第二步会带 stopActivity —— 它会掐断正在跑的那一轮。
    // 用户看到的就是「agent 正在出最终结论，忽然被强制交接」。
    // 所以先确认没有进行中的 turn；有就推迟（return deferred），
    // 下一轮 turn/end 由 auto-handoff 的 handedOff 分支补做。
    const running = hasRunningTurn((await readEvents(ctx, sessionId).catch(() => [])) ?? [])
    if (running) {
      return {
        ok: false,
        deferred: true,
        detail: '旧会话仍有进行中的轮，未强制停止（归档文件已写好）；等这一轮收尾后再移出活跃列表',
      }
    }
    try {
      await registry.archiveSession(sessionId, { stopActivity: true })
      return { ok: true, detail: '旧会话已归档，并已通知各 provider 停止它的活动' }
    } catch (error) {
      return { ok: false, detail: `旧会话归档失败（归档文件仍在，可用它恢复）：${String(error)}` }
    }
  }
}

/**
 * 执行一次交接：**归档旧上下文 → 建会话 → 写名字 → 登记总线 → 推文档 → 藏起旧会话**。
 *
 * 顺序为什么是这个顺序（每步的失败处理都由它决定）：
 *   1. **归档先做**。归档是这次交接唯一的不可逆副作用里最便宜、最可验证的一步；
 *      它失败（磁盘拒写、目录不可用、上下文不可序列化）就整体中止 ——
 *      不建新会话、不登记总线、旧会话原样继续跑（验收要求 4）。
 *   2. 归档成功后建新会话。建会话失败时归档文件保留（旧上下文没丢，可以人工恢复）。
 *   3. **把源会话的侧边栏名写进新会话自己**（sessionTitle.rename，source.kind = user）。
 *      v0.11.2 修：以前只登记总线、不写标题，侧边栏于是按交接文档抬头自动生成
 *      `# 任务：…` / `# session-…` 这种垃圾名，而且下一代交接继承不到名字。
 *      必须在 attach / followup 之前写 —— 晚一步宿主已经按第一条消息生成了 fallback 标题。
 *   4. 总线登记用**同一个名字**（手动名 → 侧边栏标题 → 新会话 id），没有名字才回退 UUID。
 *   4.5 交接提示词文件：用一次模型调用把「最后一轮要求 + 已达成结论」写成
 *      Markdown 落盘（每次交接一个新文件），路径追加进交接文档末尾并写台账。
 *      这一步 fail-open：模型超时、目录不可写都只 warn，文档照原样投递。
 *   5. 交接文档走 followup 投递（不能当 seed：surface 首家必须留给 system/message）。
 *   6. 最后把旧会话从活跃列表归档（workspaceRegistry.archiveSession），
 *      失败只记 detail，不回滚 —— 新会话已经带着交接文档跑起来了，
 *      为了「侧栏少一行」把它回滚掉才是真正的数据损失。
 *
 * @param {object} ctx 宿主 context
 * @param {object} input
 * @param {string} input.sourceSessionId 源会话
 * @param {object} [input.agent] 源 agent（拿标题/项目根/模型路由用）
 * @param {string} [input.projectRoot] 已解析好的项目根
 * @param {object} [input.config] 项目配置
 * @param {Function} [input.randomUUID] 便于测试注入
 * @returns {Promise<{ok:boolean, sessionId?:string, name?:string, sidebarTitle?:string,
 *   inheritedName?:string, text?:string, detail:string,
 *   aborted?:boolean, abortReason?:string, archiveFile?:string, archivedOldSession?:boolean,
 *   promptFile?:string, promptFileSource?:string, scheduleRetarget?:object}>}
 */
export async function runHandoff(ctx, input) {
  const { sourceSessionId, agent, config = {}, randomUUID } = input
  const projectRoot = input.projectRoot ?? (await resolveProjectRoot(ctx, agent, sourceSessionId))
  if (projectRoot === undefined) {
    return { ok: false, detail: '无法确定源会话所属项目，交接中止' }
  }

  // 归档目录本身绝不能当项目根：cwd 漂移进 .dsh-archive 时（12-10 事故），
  // 宿主会为漂出去的目录注册一个同名工作区，工作区归属解析就会把归档目录
  // 当根返回 —— 归档双层套娃、新会话落进归档目录。判据用「父目录视角」：
  // projectRoot 若恰好等于它父目录的归档目录，就是漂进去的归档目录本身。
  const archiveDirPath = archiveDirFor(dirname(projectRoot), config.archiveDir)
  if (projectRoot === archiveDirPath) {
    return {
      ok: false,
      detail: `项目根解析成了归档目录（${projectRoot}），交接中止：请检查该会话 cwd 是否漂进了归档目录，移回项目根后再交接`,
    }
  }

  const facts = await collectHandoffInput(ctx, {
    sessionId: sourceSessionId,
    agent,
    projectRoot,
    recentTurnCount: config.recentTurns ?? 3,
  })

  // ── 1) 归档旧上下文（失败 = 整体中止）──────────────────────────────
  const snapshot = await readSessionSnapshot(ctx, sourceSessionId)
  let archive
  try {
    archive = await writeContextArchive({
      projectRoot,
      archiveDir: config.archiveDir,
      sessionId: sourceSessionId,
      title: facts.title,
      context: snapshot,
    })
  } catch (error) {
    return {
      ok: false,
      aborted: true,
      abortReason: 'archive',
      detail: `旧上下文归档失败，交接已中止（未建新会话、未登记总线，原会话继续运行）：${String(error)}`,
    }
  }

  // 文档必须带着归档路径一起生成：没有这句，归档文件对新会话就是不可见的
  // （它只看得到 followup 投进来的这一段文字）。所以 buildHandoff 排在归档之后。
  //
  // 模型摘要（可选，summarizer.mode === 'llm'）：
  //   本地规则摘要只能做「挑句子」，不理解任务意图；模型能把 100+ 条事件压成
  //   一句话主线 + 3 条「做到哪」。代价是一次 LLM 往返，所以：
  //     · 默认关闭（mode: 'local'）；
  //     · 显式开启时也**有超时上限**（summarizer.timeoutMs，默认 12s），
  //       超时/报错一律静默回落到本地摘要 —— 交接不允许因为模型慢而失败；
  //     · 模型结果只覆盖 headline/bullets/next/guard 四块，
  //       「关键事实」「原始要求」永远来自原始事件，模型编不出来。
  //   为什么不在 collectHandoffInput 里做：那里在 archive 之前，
  //   模型慢会推迟归档（唯一的不可逆步骤），失败面更大。
  let digest = facts.digest
  let digestSource = digest === undefined ? 'none' : digest.source
  if (config.summarizer !== undefined && config.summarizer.mode === 'llm') {
    const material = promptMaterial({
      title: facts.title,
      requests: facts.requests,
      lastRequestRaw: facts.lastRequestRaw,
      todos: facts.todos,
      summaryLines: facts.summaryLines,
      facts: facts.facts,
      recent: facts.recent,
    })
    const fromModel = await modelDigest(ctx, {
      route: resolveAgentOptions(ctx, agent),
      material,
      timeoutMs: config.summarizer.timeoutMs,
      logger: resolve(ctx, 'logger'),
    })
    if (fromModel !== undefined) {
      // 合并而不是替换：模型没给出来的块（比如 next 为空）沿用本地摘要，
      // 保证「下一步」这一节不会因为模型偷懒而消失。
      digest = {
        headline: fromModel.headline !== '' ? fromModel.headline : digest?.headline,
        bullets: fromModel.bullets.length > 0 ? fromModel.bullets : (digest?.bullets ?? []),
        next: fromModel.next.length > 0 ? fromModel.next : (digest?.next ?? []),
        guard: fromModel.guard.length > 0 ? fromModel.guard : (digest?.guard ?? []),
        source: 'llm',
      }
      digestSource = 'llm'
    } else {
      digestSource = `${digestSource}（模型摘要失败，已回落）`
    }
  }

  let text = buildHandoff({
    ...facts,
    digest,
    todoLimit: config.todoLimit ?? 8,
    // 字数预算：交接文档是「路线图」，不是会话副本。默认 3000 字，
    // 超出部分全部留在归档里（归档是完整事件流）。
    budget: config.docBudget ?? config.budget,
    archivePath: archive.file,
    eventCount: archive.eventCount,
    // 抬头可配（docTitle: "" 即不输出那一行）
    docTitle: config.docTitle,
    conclusion: facts.conclusion,
  })

  const agents = resolve(ctx, 'agents')
  if (agents === undefined || typeof agents.create !== 'function') {
    return { ok: false, archiveFile: archive.file, detail: '宿主未提供 agents.create，无法新建会话（旧上下文已归档）' }
  }

  // 会话文件同步落盘（持久化在 create 内部完成）；
  // 这里再套一层 try，任何宿主侧异常都转成可读的失败结果，不让插件把宿主事件链带崩。
  // 新会话必须自带模型路由，否则第一轮开跑就报 has no provider/model（详见 resolveAgentOptions）。
  const route = resolveAgentOptions(ctx, agent)
  const id = makeSessionId(randomUUID ?? (() => globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}`))
  const cwd = facts.projectRoot
  let createdSession
  try {
    // 不带 seed：seed 里的 user/message 会占据 surface 首家（见文件头说明），
    // 建出来的会话第一次跑模型就变成读不回来的日志。交接文档一律走下面的 followup。
    const created = await agents.create({
      sessionId: id,
      ...(route === undefined ? {} : { agentOptions: route }),
      meta: { cwd, parentSession: sourceSessionId },
    })
    // agents.create 解析出 { agent, dispose }；session 就是宿主存储里那个实例，
    // rename 要求传同一个对象（SessionTitleService 用 ctx.sessions.get(id) === session 校验）。
    createdSession =
      created !== null && typeof created === 'object' ? (created.agent?.session ?? created.session) : undefined
  } catch (error) {
    return {
      ok: false,
      archiveFile: archive.file,
      detail: `新建会话失败：${String(error)}（旧上下文已归档：${archive.file}）`,
    }
  }

  // ── 2) 名字：把源会话的侧边栏名写进**新会话自己** ────────────────────
  // 这一步必须在 attach 与 followup **之前**：
  //   · followup 会写进第一条 user/message，宿主随后按它生成 fallback 标题，
  //     那时会话已经有标题就什么都不做 —— 晚一步，侧边栏就被交接文档的抬头占位
  //     （真实症状：# 任务：给 dsh 的量化会话配一 / # session-a1977eb3-c94b…）；
  //   · attach 之后侧栏就可能来取这条会话，先写名字 = 第一屏就对。
  // 名字来源见 session-name.js 的 inheritedNameOf（手动名 → 任意标题 → 总线名）。
  const inheritedName = inheritedNameOf({
    title: facts.title,
    kind: facts.titleKind,
    busName: facts.busName,
    sessionId: sourceSessionId,
  })
  const titled = await applySessionTitle(ctx, { sessionId: id, session: createdSession, name: inheritedName })

  // 新会话建好了，但宿主只在「走 session-controller 的常规创建路径」时才会把会话
  // attach 进 workspace（侧栏项目区据此显示）。我们走的是 agents.create，宿主不会
  // 自动挂载，所以这里手动 attach —— 否则会话在磁盘上存在、也有内容，侧栏却找不到。
  await attachToWorkspace(ctx, id, projectRoot, sourceSessionId)

  // ── 3) 总线登记：与侧边栏同一个名字（没有就回退 UUID）────────────────
  const registered = await registerBusName({
    projectRoot,
    oldSessionId: sourceSessionId,
    newSessionId: id,
    manualName: inheritedName,
  })

  // ── 4) 交接提示词文件：模型生成 → 原子落盘 → 路径回写（fail-open）───────
  // 这一步只往交接文档里**追加**一个可独立阅读的入口，不改文档结构、不改触发时机。
  // 生成成功就把文件绝对路径写进文档末尾（新会话读到的第一段文字里就有它），
  // 同时写进项目台账并打一条 info 日志；生成失败（模型超时/目录不可写）只 warn，
  // 下面的 seedAndWake 照原样跑 —— 交接永远有产物。
  const promptFile = await generateHandoffPromptFile(ctx, {
    facts,
    digest,
    route,
    config,
    projectRoot,
    sourceSessionId,
    newSessionId: id,
    archivePath: archive.file,
    logger: resolve(ctx, 'logger'),
  })
  if (promptFile.ok === true && typeof promptFile.file === 'string') {
    text = `${text.trimEnd()}\n\n${handoffFileSection(promptFile.file, {
      source: promptFile.source,
      bytes: promptFile.bytes,
      ledger: promptFile.ledger,
    })}\n`
  }

  // ── 5) 投递交接文档 ────────────────────────────────────────────────
  const seeded = await seedAndWake(ctx, {
    sessionId: id,
    text,
    name: registered.name ?? (inheritedName === '' ? undefined : inheritedName),
  })

  // ── 5.5) 活跃定时任务跟随到新会话，之后才允许归档旧会话 ────────────
  // 宿主 dsh-schedule 监听 workspace/session-stop：归档旧会话会直接删掉仍绑定它的
  // 活跃任务。所以改绑必须在 archiveOldSession **之前**，用新会话作为 actor，
  // expectedUpdatedAt 做 CAS，只改 target，不重建任务、不丢 rrule/下一次触发时间。
  // schedule 不存在时跳过；发现任务却改绑失败时保留旧会话，让自动交接下一轮重试，
  // 不因为一个可选服务的瞬时故障把用户的定时任务删掉。
  const scheduleRetarget = await rebindScheduleTargets(ctx, {
    sourceSessionId,
    newSessionId: id,
  })

  // ── 6) 旧会话不再出现在活跃列表 ────────────────────────────────────
  const hidden = scheduleRetarget.pending
    ? { ok: false, deferred: true, detail: '旧会话暂不归档：仍有定时任务未完成改绑，将在下一轮重试' }
    : await archiveOldSession(ctx, sourceSessionId)

  return {
    ok: true,
    sessionId: id,
    ...(registered.name === undefined ? {} : { name: registered.name }),
    // 名字继承的三种结局：写进新会话标题（sidebarTitle）、没有名字可继承（两者都没有）、
    // 写了但宿主不认（titled.ok === false，detail 里带原因，交接照常完成）
    ...(titled.ok === true && titled.name !== undefined ? { sidebarTitle: titled.name } : {}),
    ...(inheritedName === '' ? {} : { inheritedName }),
    archiveFile: archive.file,
    archiveBytes: archive.bytes,
    archivedOldSession: hidden.ok,
    scheduleRetarget,
    ...(promptFile.ok === true && typeof promptFile.file === 'string'
      ? { promptFile: promptFile.file, promptFileSource: promptFile.source }
      : {}),
    text,
    detail: [
      titled.detail,
      seeded.detail,
      registered.detail,
      hidden.detail,
      ...(scheduleRetarget.status === 'retargeted' || scheduleRetarget.status === 'partial' || scheduleRetarget.status === 'failed'
        ? [scheduleRetarget.detail]
        : []),
      `旧上下文已归档：${archive.file}（${archive.bytes} 字节，${archive.eventCount} 条事件）`,
      promptFile.ok === true && typeof promptFile.file === 'string'
        ? `交接提示词文件：${promptFile.file}（${promptFile.source}，${promptFile.bytes} 字节）`
        : '交接提示词文件未生成（原因见 warn 日志），交接文档照常投递',
      `交接文档：${text.length} 字，摘要来源 ${digestSource}`,
      route === undefined
        ? '⚠ 没有解析到模型路由：新会话需要先在界面里选一个模型再发消息，否则宿主会报 has no provider/model'
        : `模型：${route.provider}/${route.model}`,
    ]
      .filter((line) => line !== '')
      .join('；'),
  }
}
