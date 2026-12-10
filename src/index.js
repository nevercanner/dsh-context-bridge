/**
 * host 半 —— 自动 + 手动交接。
 *
 * v0.2.0 起有两条触发路径：
 *   · **自动**：监听 `session/event`，会话跑到 `handoffRounds` 轮（默认 30）的
 *     `turn/end` 上强制交接一次（见 auto-handoff.js）。阈值每次判断前重读
 *     `.dsh-bridge.json`，中途改值下一轮就生效，不用重启。
 *   · **手动**：会话行菜单 / 面板按钮 → HTTP /run（人的即时判断，永远保留）。
 *
 * 交接的动作固定为五步：归档旧上下文 → 建新会话 → 登记总线（侧边栏手动名，
 * 没有则回退 UUID）→ 投递交接文档 → 把旧会话从活跃列表归档。
 * 归档写盘失败时整体中止，不建会话、不登记总线，原会话继续跑。
 * 投递之前还有一步「交接提示词文件」：用一次模型调用把最后一轮要求与已达成
 * 结论写成 Markdown 落盘，路径追加进交接文档末尾（详见 handoff-prompt.js）。
 * 这一步 fail-open：模型超时、目录不可写都只 warn，不影响上面的五步。
 *
 * 设计约束（来自 2026-11-09 的真实事故，仍然有效）：
 *   1. **不注册任何 DOM 兜底**。dsh-session-send 曾用 DOM 变更观察器扫描
 *      所有 role="menu"，再把自建节点塞进 React 管理的容器 —— React 下一次
 *      渲染抹掉它，观察器再插一次，打开模型菜单就把渲染进程主线程锁死。
 *   2. Client 半只用官方 slot，改动需整机重启才生效（运行中改会 rev 失配）。
 *   3. 宿主服务一律 ctx.get() + try 兜底读取，不做静态 import，
 *      也绝不裸读 ctx.xxx（未声明 inject 时会抛）。
 *   4. 监听只挂在 `session/event` 上，且只在 `turn/end` 之后动作 —— 不在
 *      turn 中途打断，不动宿主的 LLM 流。
 */

import {
  CONFIG_DEFAULTS,
  ROUNDS_CHOICES,
  describeConfig,
  normalizeRoot,
  readProjectConfig,
  writeHandoffRounds,
} from './project-config.js'
import { runHandoff, resolveProjectRoot } from './handoff-host.js'
import { readNames, nameOf, namesPathFor } from './bus-names.js'
import { createAutoHandoff } from './auto-handoff.js'
import { archiveDirFor } from './archive.js'
import { describeHandoffStorage, fillHandoffFileName, latestHandoffRecord } from './handoff-file.js'
import { countTurns } from './rounds.js'
import { randomUUID } from 'node:crypto'

export const name = 'dsh-context-bridge'
export const description =
  '会话交接：会话跑到 30 轮（可配：菜单可选 15/20/25/30/40/50）自动强制交接 —— 旧上下文完整归档、新会话接续、' +
  '并用侧边栏手动名注册到会话总线；也可在会话行菜单里手动触发。'

/** 不需要任何必需服务；其余全部 ctx.get 兜底。 */
export const inject = []

function get(ctx, key) {
  try {
    const value = typeof ctx?.get === 'function' ? ctx.get(key) : undefined
    if (value !== undefined) return value
  } catch {
    // 继续
  }
  try {
    return ctx?.[key]
  } catch {
    return undefined
  }
}

/** 正在交接的会话，防重复点击。 */
const inFlight = new Set()

/**
 * 自动交接执行器的引用。apply 时赋值，routesFor 里的 status 读它把
 * 「为什么没交接」暴露到侧栏。用 ref 而不是闭包变量，是因为 routesFor
 * 是在 ctx.inject 回调里构造的，早于 auto 的创建。
 */
const autoRef = { current: undefined }

async function projectRootOf(ctx, agent, sessionId) {
  if (agent !== undefined) {
    const fromAgent = await resolveProjectRoot(ctx, agent, sessionId)
    if (fromAgent !== undefined) return fromAgent
  }
  // 不再退到宿主全局 cwd/defaultCwd：那是**进程**的工作目录，不是「这个会话的项目」。
  // 拿它兜底等于拿一个全局值猜项目 —— 猜错就把交接产物写进别的项目（12-10 事故的放大器）。
  // 会话未激活（只给了 id）时，resolveProjectRoot 内部会走 sessionQuery 的持久化头兜底。
  return resolveProjectRoot(ctx, undefined, sessionId)
}

/**
 * 手工触发（侧栏菜单 / 面板按钮走这里）。
 * 只有人被点的那一下才调用；没有别的地方会调用它。
 */
async function manualHandoff(ctx, logger, { sessionId, projectRoot }) {
  if (inFlight.has(sessionId)) {
    return { ok: false, detail: '这个会话的交接正在进行中，请稍候' }
  }
  inFlight.add(sessionId)
  try {
    const agents = get(ctx, 'agents')
    const agent = typeof agents?.get === 'function' ? agents.get(sessionId) : undefined
    const root = projectRoot ?? (await projectRootOf(ctx, agent, sessionId))
    if (root === undefined) {
      return { ok: false, detail: '无法确定该会话所属项目，交接已取消（没有创建任何东西）' }
    }
    const config = await readProjectConfig(root)
    if (config.enabled !== true) {
      return {
        ok: false,
        detail: `本项目已关闭交接：把 ${root} 下的 .dsh-bridge.json 改成 {"enabled": true}，或直接删掉该文件（删除后默认开启）`,
      }
    }
    const result = await runHandoff(ctx, { sourceSessionId: sessionId, agent, projectRoot: root, config, randomUUID })
    if (result.ok) {
      logger?.info?.(
        `[dsh-context-bridge] 手动交接完成：${sessionId} → ${result.sessionId}` +
          (result.name === undefined ? '' : `（名「${result.name}」）`),
      )
    }
    return result
  } catch (error) {
    logger?.warn?.(`[dsh-context-bridge] 手动交接异常：${String(error)}`)
    return { ok: false, detail: String(error) }
  } finally {
    inFlight.delete(sessionId)
  }
}

// ───────────────────────────── HTTP 路由 ─────────────────────────────

const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }

function sendJson(res, status, body) {
  try {
    res.statusCode = status
    for (const [key, value] of Object.entries(JSON_HEADERS)) res.setHeader(key, value)
    res.end(JSON.stringify(body))
  } catch {
    // 连接已断
  }
}

function rejectionOf(ctx, req) {
  try {
    const connection = get(ctx, 'connection')
    if (connection === undefined) return undefined
    return typeof connection.requestRejection === 'function' ? connection.requestRejection(req) : undefined
  } catch {
    return undefined
  }
}

async function readBody(req) {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  if (chunks.length === 0) return {}
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    return parsed !== null && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

export function routesFor(ctx, logger) {
  return [
    {
      method: 'GET',
      path: '/plugins/dsh-context-bridge/status',
      async handler(req, res) {
        const url = new URL(String(req.url ?? '/'), 'http://x')
        const sessionId = url.searchParams.get('session')?.trim() ?? ''
        const rawRoot = url.searchParams.get('project')?.trim() ?? ''
        let projectRoot = rawRoot
        if (projectRoot === '') {
          const agents = get(ctx, 'agents')
          const agent = sessionId === '' ? undefined : agents?.get?.(sessionId)
          projectRoot = (await projectRootOf(ctx, agent, sessionId)) ?? ''
        }
        if (projectRoot === '') {
          const fallback = await projectRootOf(ctx, undefined, sessionId)
          if (fallback !== undefined) projectRoot = fallback
        }
        if (projectRoot === '') return sendJson(res, 200, { enabled: false, status: '无法确定项目根', sessionId })
        const config = await readProjectConfig(projectRoot)
        const names = await readNames(projectRoot)
        const busName = sessionId === '' ? undefined : nameOf(names, sessionId)
        // 交接提示词文件的落点：配置 > 环境变量 > 默认，来源一起暴露，
        // 这样「文件到底写到哪、为什么写到那」在面板上就能看懂。
        const handoffStorage = describeHandoffStorage({ config, projectRoot })
        // 当前轮次：读活会话的内存快照；读不到就给 null（界面显示「—」，别拿假的 0 骗人）
        let rounds = null
        // 本会话是不是交接产物：runHandoff 建会话时写进 meta.parentSession。
        // 面板据此区分「交接后的新会话」与「交接前的源会话」—— 只给归档目录和提示词
        // 文件路径，读者分不清现在看的是哪一侧的内容（用户实测痛点）。
        let parentSession = ''
        if (sessionId !== '') {
          try {
            const liveAgent = get(ctx, 'agents')?.get?.(sessionId)
            const snapshot =
              typeof liveAgent?.session?.snapshotEvents === 'function' ? liveAgent.session.snapshotEvents() : undefined
            const counted = countTurns(Array.isArray(snapshot) ? snapshot : [])
            if (counted > 0) rounds = counted
            const meta = liveAgent?.session?.meta ?? liveAgent?.meta
            parentSession = String(meta?.parentSession ?? '')
          } catch {
            // 状态面板不该因为这个 500
          }
        }
        // 交接状态（时间锚点）：continued = 本会话由交接创建；armed = 自动交接待触发；
        // idle = 手动。首屏第一行就答「这是交接前还是交接后」，不用翻归档目录猜。
        let handoffState = 'idle'
        if (parentSession !== '') handoffState = 'continued'
        else if (config.autoHandoff === true && rounds !== null && rounds < config.handoffRounds) {
          handoffState = 'armed'
        }
        // 会话记录侧能读到的那一份：取台账最后一条（交接一结束就可读，不用翻宿主日志）。
        // `at` 一并带出：面板能写「上次交接：时间」，交接前/后的时间锚点就有了。
        const lastHandoff = await latestHandoffRecord(handoffStorage.dir)
        return sendJson(res, 200, {
          enabled: config.enabled === true,
          status: describeConfig(config),
          mode: config.autoHandoff === true ? 'auto+manual' : 'manual',
          projectRoot,
          projectName: projectRoot.split(/[\\/]/).filter(Boolean).pop() ?? '',
          todoLimit: config.todoLimit,
          recentTurns: config.recentTurns,
          autoHandoff: config.autoHandoff === true,
          handoffRounds: config.handoffRounds,
          roundsMode: config.roundsMode,
          docTitle: config.docTitle,
          archiveDir: config.archiveDir,
          archiveDirPath: archiveDirFor(projectRoot, config.archiveDir),
          // 交接提示词文件（v0.7.0 新增）
          handoffDir: config.handoffDir,
          handoffDirPath: handoffStorage.dir,
          handoffDirSource: handoffStorage.dirSource,
          handoffFileName: config.handoffFileName,
          handoffFileNameTemplate: handoffStorage.template,
          handoffFileNameSource: handoffStorage.templateSource,
          handoffFileNameExample: fillHandoffFileName(handoffStorage.template, { sessionId: sessionId || 'session' }),
          // 会话记录侧能读到的那一份：交接一结束就可读，不用翻宿主日志；`at` 是时间锚点。
          handoffLastFile: lastHandoff?.file ?? null,
          handoffLastAt: lastHandoff?.at ?? null,
          // 交接前/后的时间锚点（用户实测痛点：面板只看得到归档目录与提示词文件路径，
          // 分不清现在看的是交接前的源会话内容，还是准备交接/已交接后的内容）。
          parentSession: parentSession || null,
          handoffState,
          rounds,
          busName: busName ?? null,
          namesPath: namesPathFor(projectRoot),
          // 为什么这一轮没交接：把 skip 原因直接摆在侧栏，省得用户去翻宿主日志。
          // auto 由 apply 里的 ctx.effect 注入（读 status 时可能还没初始化，所以判空）。
          lastSkip: autoRef.current?.lastSkip?.get(sessionId) ?? null,
          sessionId,
        })
      },
    },
    {
      method: 'POST',
      path: '/plugins/dsh-context-bridge/config',
      async handler(req, res) {
        const body = await readBody(req)
        const sessionId = typeof body.session === 'string' ? body.session.trim() : ''
        const agents = get(ctx, 'agents')
        const agent = sessionId === '' ? undefined : agents?.get?.(sessionId)
        let root = typeof body.project === 'string' && body.project.trim() !== '' ? body.project.trim() : undefined
        root ??= await projectRootOf(ctx, agent, sessionId)
        if (root === undefined || root === '') {
          return sendJson(res, 400, { error: { code: 'E_PROJECT', message: '无法确定该会话所属项目' } })
        }
        const rounds = body.handoffRounds ?? body.rounds
        if (rounds === undefined || rounds === null || rounds === '') {
          return sendJson(res, 400, { error: { code: 'E_ROUNDS', message: '缺少 handoffRounds' } })
        }
        const result = await updateHandoffRounds(root, rounds)
        if (!result.ok) {
          return sendJson(res, 400, { error: { code: 'E_CONFIG', message: result.reason } })
        }
        return sendJson(res, 200, {
          ok: true,
          handoffRounds: result.handoffRounds,
          status: describeConfig(result.config),
          projectRoot: root,
          sessionId,
        })
      },
    },
    {
      method: 'POST',
      path: '/plugins/dsh-context-bridge/run',
      async handler(req, res) {
        const body = await readBody(req)
        const sessionId = typeof body.session === 'string' ? body.session.trim() : ''
        if (sessionId === '') return sendJson(res, 400, { error: { code: 'E_SESSION', message: '缺少 session' } })
        let root
        if (typeof body.project === 'string' && body.project.trim() !== '') {
          try {
            root = normalizeRoot(body.project)
          } catch (error) {
            return sendJson(res, 400, { error: { code: 'E_PROJECT', message: String(error) } })
          }
        }
        const result = await manualHandoff(ctx, logger, { sessionId, projectRoot: root })
        return sendJson(res, result.ok ? 200 : 500, result)
      },
    },
    {
      // 菜单里的「交接轮数」写入口。只改 <项目>/.dsh-bridge.json 的 handoffRounds，
      // 其它字段原样保留；文件坏了拒绝覆盖（覆盖等于悄悄丢用户手写的配置）。
      // 改完下一轮 turn/end 就按新阈值判断 —— 自动交接每次判断前重读配置，不需要重启。
      method: 'POST',
      path: '/plugins/dsh-context-bridge/config',
      async handler(req, res) {
        const body = await readBody(req)
        const sessionId = typeof body.session === 'string' ? body.session.trim() : ''
        const roundsRaw = body.handoffRounds
        const rounds = typeof roundsRaw === 'number' ? roundsRaw : Number(roundsRaw)
        if (!Number.isFinite(rounds)) {
          return sendJson(res, 400, {
            error: {
              code: 'E_ROUNDS',
              message: `handoffRounds 必须是数字（可选 ${ROUNDS_CHOICES.join('/')}）`,
            },
          })
        }
        let root = ''
        if (typeof body.project === 'string' && body.project.trim() !== '') {
          try {
            root = normalizeRoot(body.project)
          } catch (error) {
            return sendJson(res, 400, { error: { code: 'E_PROJECT', message: String(error) } })
          }
        } else {
          if (sessionId === '') {
            return sendJson(res, 400, { error: { code: 'E_SESSION', message: '缺少 session 或 project' } })
          }
          const agent = get(ctx, 'agents')?.get?.(sessionId)
          root = (await projectRootOf(ctx, agent, sessionId)) ?? ''
          if (root === '') {
            return sendJson(res, 400, { error: { code: 'E_PROJECT', message: '无法确定会话所属项目' } })
          }
        }
        try {
          const written = await writeHandoffRounds(root, rounds)
          logger?.info?.(
            `[dsh-context-bridge] 交接轮数改为 ${written.handoffRounds}（${written.file}，${written.created ? '新建' : '已更新'}）`,
          )
          return sendJson(res, 200, { ok: true, ...written, projectRoot: root })
        } catch (error) {
          return sendJson(res, 409, { error: { code: 'E_CONFIG', message: String(error) } })
        }
      },
    },
    {
      // 菜单要展示可选项与当前值，这里给一份最小的「配置视图」：
      // 不暴露路径细节，只给轮数与自动交接开关（前端据此渲染选择器）。
      method: 'GET',
      path: '/plugins/dsh-context-bridge/rounds',
      async handler(req, res) {
        const url = new URL(String(req.url ?? '/'), 'http://x')
        const sessionId = url.searchParams.get('session')?.trim() ?? ''
        const agent = sessionId === '' ? undefined : get(ctx, 'agents')?.get?.(sessionId)
        const root = (await projectRootOf(ctx, agent, sessionId)) ?? ''
        const config = root === '' ? { ...CONFIG_DEFAULTS } : await readProjectConfig(root)
        return sendJson(res, 200, {
          choices: ROUNDS_CHOICES,
          handoffRounds: config.handoffRounds ?? CONFIG_DEFAULTS.handoffRounds,
          autoHandoff: config.autoHandoff !== false,
        })
      },
    },
  ]
}

/**
 * 插件入口。挂两条 HTTP 路由，别的什么都不做 —— 没有事件监听。
 *
 * @param ctx 宿主 context
 * @param rawConfig 组合文件里的 config
 */
export function apply(ctx, rawConfig = {}) {
  const logger = get(ctx, 'logger')
  const config = rawConfig !== null && typeof rawConfig === 'object' ? rawConfig : {}
  if (config.enabled === false) {
    logger?.debug?.('[dsh-context-bridge] 组合层 enabled=false（项目开关以 .dsh-bridge.json 为准）')
  }

  const disposers = []
  try {
    ctx.inject?.(['webServer'], () => {
      const webServer = get(ctx, 'webServer') ?? get(ctx, 'httpServer')
      if (webServer === undefined || typeof webServer.register !== 'function') {
        logger?.warn?.('[dsh-context-bridge] 宿主没有 webServer，侧栏入口将无法读取状态')
        return
      }
      for (const route of routesFor(ctx, logger)) {
        try {
          const dispose = webServer.register({
            kind: 'exact',
            path: route.path,
            handler: async (req, res) => {
              const rejection = rejectionOf(ctx, req)
              if (rejection !== undefined) {
                return sendJson(res, rejection, { error: { code: 'E_AUTH', message: 'unauthorized' } })
              }
              if (String(req.method ?? 'GET').toUpperCase() !== route.method) {
                return sendJson(res, 405, { error: { code: 'E_METHOD', message: `${route.method} only` } })
              }
              try {
                await route.handler(req, res)
              } catch (error) {
                sendJson(res, 500, { error: { code: 'E_INTERNAL', message: String(error) } })
              }
            },
          })
          if (typeof dispose === 'function') disposers.push(dispose)
        } catch (error) {
          logger?.warn?.(`[dsh-context-bridge] 注册路由 ${route.path} 失败：${String(error)}`)
        }
      }
    })
  } catch (error) {
    logger?.warn?.(`[dsh-context-bridge] webServer 注入失败：${String(error)}`)
  }

  // 自动交接：唯一一个事件监听，只认 session/event 的 turn/end
  const auto = createAutoHandoff({ ctx, logger, inFlight, randomUUID })
  autoRef.current = auto
  try {
    const dispose = auto.listen()
    if (typeof dispose === 'function') disposers.push(dispose)
  } catch (error) {
    logger?.warn?.(`[dsh-context-bridge] 自动交接监听注册失败：${String(error)}`)
  }

  ctx.effect?.(() => () => {
    for (const dispose of disposers.splice(0)) {
      try {
        dispose()
      } catch {
        // 忽略卸载异常
      }
    }
    auto.lastAttempt.clear()
    auto.lastSkip.clear()
    autoRef.current = undefined
    inFlight.clear()
  }, 'dsh-context-bridge: lifetime')

  logger?.info?.(
    `[dsh-context-bridge] 已装载（自动交接阈值 ${CONFIG_DEFAULTS.handoffRounds} 轮，以 .dsh-bridge.json 的 handoffRounds 为准；手动触发保留）`,
  )
}
