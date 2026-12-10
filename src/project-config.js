/**
 * 项目级配置 —— 与 dsh-session-send 同款：每个项目自己的 .dsh-bridge.json。
 *
 * 触发方式有两条，都在这里配：
 *   · **自动**（v0.2.0 起）：会话跑到 `handoffRounds` 轮（默认 30）就强制交接一次，
 *     交接完立刻把旧上下文归档、旧会话从活跃列表移除。
 *   · **手动**：会话行菜单 / 面板按钮随时可以交接。
 *   `autoHandoff: false` 可关掉自动那条，只留手动。
 *
 * 「下一轮就生效」：这些值**每次判断前都重新读盘**（见 index.js 的
 * installAutoHandoff），插件里没有任何缓存副本，所以会话中途改阈值不用重启。
 */

import { existsSync, statSync } from 'node:fs'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

export const CONFIG_FILE = '.dsh-bridge.json'

const DEFAULTS = {
  /**
   * 默认开启：没有配置文件 = 可用。
   */
  enabled: true,
  /** 交接文档里最多列几条待办。 */
  todoLimit: 12,
  /** 最近几轮放进交接文档。 */
  recentTurns: 3,
  /** 交接后是否自动把界面切到新会话（只是导航，不涉及别的副作用）。 */
  openNewSession: true,
  /** 自动交接：跑到 handoffRounds 轮就强制交接（默认开）。显式 false = 只留手动。 */
  autoHandoff: true,
  /** 自动交接阈值（轮）。默认 30（12-10 用户要求从 15 提到 30，减少频繁换会话）；
   *  改它下一轮即生效，无需重启。 */
  handoffRounds: 30,
  /**
   * 一轮怎么算（v0.5.0）：
   *   · `turn`（默认）：宿主每个 turn/end 算一轮 —— 含评审打回重写、自动续跑的轮，
   *     保护上下文最快，但用户会觉得「才聊了两句就到 30 轮」。
   *   · `user`：只有「含真实用户消息（source.kind === 'user'）的轮」才计数 ——
   *     更贴近「30 轮对话」的直觉，自动重试不白吃轮次。
   * 改它同样下一轮生效。
   */
  roundsMode: 'turn',
  /**
   * 交接文档抬头：
   *   · `session`（默认）：直接用**原会话的名字**（侧边栏手动名优先，其次会话标题）；
   *     一个名字都没有就不输出抬头。
   *   · `""` / `false`：不输出抬头。
   *   · 其它文本：`# <文本>：<项目名>`。
   * 抬头对任何逻辑都无依赖，去掉不影响交接。
   */
  docTitle: 'session',
  /** 旧上下文归档目录（相对项目根）。 */
  archiveDir: '.dsh-archive',
  /**
   * 交接文档的字数预算（默认 3000）。超出时先砍「最近几轮」整节，再硬截断。
   * 文档是路线图不是会话副本 —— 细节全在归档文件里。
   */
  docBudget: 3000,
  /**
   * 摘要生成方式：
   *   · `local`（默认）：纯本地规则压缩，零网络零延迟，交接永远不因摘要失败。
   *   · `llm`：额外调一次模型把事件压成「一句话 + 做到哪 + 下一步」。
   *     有 timeoutMs 上限，超时/报错静默回落 local。
   */
  summarizer: { mode: 'local', timeoutMs: 12000 },
  /**
   * 交接提示词文件的落盘目录。空 = 不配，由 handoff-file.js 依次看
   * 环境变量 `DSH_CONTEXT_BRIDGE_HANDOFF_DIR`、常量默认
   * `~/.dsh/dsh-context-bridge/handoffs`。相对路径按项目根解析。
   */
  handoffDir: '',
  /**
   * 交接提示词文件名模板。空 = 不配，走常量默认
   * `handoff-{stamp}-{sessionId8}.md`（或环境变量
   * `DSH_CONTEXT_BRIDGE_HANDOFF_FILE_NAME`）。模板必须保留 `{stamp}` 与
   * `{sessionId8}`，否则退回默认并 warn。
   */
  handoffFileName: '',
}

export function normalizeRoot(value) {
  const raw = typeof value === 'string' ? value.trim() : ''
  if (raw === '') throw new Error('缺少项目根目录')
  const normalized = raw.replace(/\\/g, '/').replace(/\/+$/, '')
  if (normalized === '') throw new Error('项目根目录不合法')
  if (!existsSync(normalized)) throw new Error(`项目目录不存在：${normalized}`)
  if (!statSync(normalized).isDirectory()) throw new Error(`不是目录：${normalized}`)
  return normalized
}

export function configPathFor(projectRoot) {
  return join(projectRoot, CONFIG_FILE)
}

/** 菜单里可选交接轮数（预设）。自定义值仍可直接改 .dsh-bridge.json。 */
export const ROUNDS_CHOICES = Object.freeze([15, 20, 25, 30, 40, 50])

/**
 * 只改一个项目的 handoffRounds，其余字段原样保留（菜单「交接轮数」用）。
 *
 * 三条原则与 dsh-session-send 的项目开关一致：
 *   · 文件不存在 → 新建，只写需要的字段；
 *   · 文件存在 → 读出来改一个键再写回，绝不覆盖用户手写的其它设置；
 *   · 文件坏了 → 抛出，**不写**。覆盖坏文件等于悄悄丢掉用户写的内容。
 * 原子写（tmp + rename）：中途失败不留半个 JSON。
 */
export async function writeHandoffRounds(projectRoot, rounds) {
  const value = pickNumber(rounds, DEFAULTS.handoffRounds, 1, 500)
  const file = configPathFor(projectRoot)
  const created = !existsSync(file)
  let block = {}
  if (!created) {
    const raw = await readFile(file, 'utf8')
    if (raw.trim() !== '') {
      try {
        const parsed = JSON.parse(raw)
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) block = parsed
        else throw new Error('配置根节点不是对象')
      } catch (error) {
        throw new Error(`${CONFIG_FILE} 无法解析，拒绝覆盖（请先手工修好）：${String(error)}`)
      }
    }
  }
  block.handoffRounds = value
  const text = JSON.stringify(block, null, 2) + '\n'
  const temporary = `${file}.${process.pid}.${Date.now()}.tmp`
  await mkdir(dirname(file), { recursive: true })
  await writeFile(temporary, text, 'utf8')
  await rename(temporary, file)
  return { file, handoffRounds: value, created }
}

function pickNumber(value, fallback, min, max) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  const rounded = Math.floor(value)
  if (rounded < min) return min
  if (rounded > max) return max
  return rounded
}

/** 归档目录：只接受非空字符串；空/非法一律回默认。 */
function pickPath(value) {
  const raw = typeof value === 'string' ? value.trim().replace(/\\/g, '/').replace(/\/+$/, '') : ''
  if (raw === '' || raw === '.') return DEFAULTS.archiveDir
  return raw
}

/** 摘要配置：只认 local/llm，超时夹在 2s~60s 之间（更短等于必然超时，更长会挂住事件链）。 */
function pickSummarizer(value) {
  const source = value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {}
  return {
    mode: source.mode === 'llm' ? 'llm' : 'local',
    timeoutMs: pickNumber(source.timeoutMs, DEFAULTS.summarizer.timeoutMs, 2000, 60000),
  }
}

/** 抬头：显式 false → 不输出；字符串 → 去掉首部 # 与空白；其余（含缺省）→ 默认「交接文档」。 */
function pickDocTitle(value) {
  if (value === false) return ''
  if (typeof value !== 'string') return DEFAULTS.docTitle
  return value.replace(/^#+\s*/, '').trim()
}

/**
 * 可选路径：空 = 不配（继续看环境变量/常量默认），其余保留原写法。
 * 这里**不**把它解析成绝对路径：项目根可能还没解析出来，交给 handoff-file.js。
 */
function pickOptionalPath(value) {
  if (typeof value !== 'string') return ''
  const raw = value.trim()
  return raw === '.' ? '' : raw
}

/** 命名模板：空 = 不配；合法性（必须含 {stamp}/{sessionId8}）在写盘前校验。 */
function pickTemplate(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/** 把磁盘上的原始配置规范化；坏文件一律按默认（开启）处理，绝不因为配置错就让插件抛。 */
export function normalizeConfig(raw) {
  const source = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  return {
    // 只有显式写 false 才关闭；没写、写坏、写别的都是开启。
    enabled: source.enabled !== false,
    todoLimit: pickNumber(source.todoLimit, DEFAULTS.todoLimit, 1, 50),
    recentTurns: pickNumber(source.recentTurns, DEFAULTS.recentTurns, 0, 10),
    openNewSession: source.openNewSession !== false,
    // 自动交接默认开；显式 false 只留手动。
    autoHandoff: source.autoHandoff !== false,
    // 1~500 轮之间夹紧：0 或负数会让「每轮都交接」，那等于把会话撕碎。
    handoffRounds: pickNumber(source.handoffRounds, DEFAULTS.handoffRounds, 1, 500),
    // 只认 'user'；写别的（含缺省）都按 turn 算，保持 0.2.0 以来的口径。
    roundsMode: source.roundsMode === 'user' ? 'user' : 'turn',
    docTitle: pickDocTitle(source.docTitle),
    archiveDir: pickPath(source.archiveDir),
    // 400 字以下文档承载不了任何有效信息，30000 字以上等于没压缩。
    docBudget: pickNumber(source.docBudget, DEFAULTS.docBudget, 400, 30000),
    summarizer: pickSummarizer(source.summarizer),
    // 交接提示词文件：空值表示「继续看环境变量/常量默认」，不是禁用。
    handoffDir: pickOptionalPath(source.handoffDir),
    handoffFileName: pickTemplate(source.handoffFileName),
  }
}

/** 读一个项目的配置；文件缺失或损坏都返回默认（开启）。 */
export async function readProjectConfig(projectRoot) {
  const file = configPathFor(projectRoot)
  if (!existsSync(file)) return { ...DEFAULTS, path: file, present: false }
  try {
    const raw = await readFile(file, 'utf8')
    if (raw.trim() === '') return { ...DEFAULTS, path: file, present: true }
    return { ...normalizeConfig(JSON.parse(raw)), path: file, present: true }
  } catch {
    return { ...DEFAULTS, path: file, present: true, broken: true }
  }
}

export function describeConfig(config) {
  if (config.enabled !== true) return '已关闭（本项目写了 enabled: false）'
  const rounds = Number(config.handoffRounds) > 0 ? Number(config.handoffRounds) : DEFAULTS.handoffRounds
  const auto = config.autoHandoff === true ? `自动交接：${rounds} 轮` : '仅手动触发'
  if (config.broken === true) return `配置文件无法解析，已按默认开启（${auto}）`
  if (config.present === false) return `已开启（默认：${rounds} 轮自动交接）`
  return `已开启（${auto}）`
}

/**
 * 更新某个项目的 handoffRounds（UI 菜单/面板改阈值走这里）。
 *
 * 只改这一个键，其余配置原样保留；写盘前先规范化，保证写出去的值在 1–500 之间。
 * 写完立刻生效：auto-handoff 每次判断前都会重新 readProjectConfig，没有缓存。
 *
 * @returns {Promise<{ok: true, handoffRounds: number, config: object}|{ok: false, reason: string}>}
 */
export async function updateHandoffRounds(projectRoot, value) {
  let root
  try {
    root = normalizeRoot(projectRoot)
  } catch (error) {
    return { ok: false, reason: String(error?.message ?? error) }
  }
  const file = configPathFor(root)
  let current = {}
  try {
    const raw = await readFile(file, 'utf8')
    if (raw.trim() !== '') {
      const parsed = JSON.parse(raw)
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) current = parsed
    }
  } catch {
    // 损坏或不存在：按默认配置重建，只保留这一项明确改过的值
  }
  const candidate = typeof value === 'string' && value.trim() !== '' ? Number(value) : value
  if (typeof candidate !== 'number' || !Number.isFinite(candidate)) {
    return { ok: false, reason: 'handoffRounds 必须是 1–500 的数字' }
  }
  const rounds = pickNumber(candidate, DEFAULTS.handoffRounds, 1, 500)
  const merged = normalizeConfig({ ...current, handoffRounds: rounds })
  // 保留用户原本写在文件里的其它键（含未在 DEFAULTS 里声明的扩展字段）
  const next = { ...current, handoffRounds: merged.handoffRounds }
  try {
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, JSON.stringify(next, null, 2) + '\n', 'utf8')
  } catch (error) {
    return { ok: false, reason: `写配置失败：${String(error?.message ?? error)}` }
  }
  return { ok: true, handoffRounds: merged.handoffRounds, config: { ...merged, path: file, present: true } }
}

export const CONFIG_DEFAULTS = DEFAULTS
