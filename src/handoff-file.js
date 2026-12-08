/**
 * 交接提示词文件的落盘层：解析目录/命名 → 原子写 → 项目侧台账。
 *
 * 为什么不复用 archive.js：那一层写的是一整份「旧会话上下文归档」（JSON，
 * 给人和模型回查用），文件名带 ISO 时间、路径被钉在 .dsh-archive。这里要的是
 * 一份**可以直接粘进新会话**的 Markdown 提示词，位置、命名、失败语义都不一样
 * （归档失败要中止交接，提示词文件失败只许 warn）。两边唯一的交集是「都在
 * 项目里留痕」，所以这一层不依赖 archive.js：目录、台账、写盘全按自己的规则走。
 *
 * 没有静态 import @deepseek-ai/*，也没有异步之外的副作用：测试可以直接调。
 */

import { existsSync } from 'node:fs'
import { appendFile, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve as resolvePath } from 'node:path'

/** 目录覆盖：插件配置 handoffDir 为空时才看它。 */
export const HANDOFF_DIR_ENV = 'DSH_CONTEXT_BRIDGE_HANDOFF_DIR'
/** 命名模板覆盖：插件配置 handoffFileName 为空时才看它。 */
export const HANDOFF_FILE_NAME_ENV = 'DSH_CONTEXT_BRIDGE_HANDOFF_FILE_NAME'
/** 默认命名模板。两个占位符缺一不可，见 {@link handoffFileNameTemplate}。 */
export const DEFAULT_HANDOFF_FILE_NAME = 'handoff-{stamp}-{sessionId8}.md'
/** 模板里必须保留的占位符。 */
export const HANDOFF_FILE_PLACEHOLDERS = ['{stamp}', '{sessionId8}']
/** 记录每条交接产物的 JSONL 台账，落在项目归档目录里。 */
export const HANDOFF_LEDGER_FILE = 'handoffs.jsonl'

/**
 * 常量默认目录：`~/.dsh/dsh-context-bridge/handoffs`。
 * 不用项目内目录：交接产物是「跨会话」的东西，放在项目里容易被提交进仓库，
 * 也会跟着 worktree 一起被清掉。
 */
export function defaultHandoffDir(home = homedir()) {
  return join(home, '.dsh', 'dsh-context-bridge', 'handoffs')
}

/** 常量默认值（配置表/status 路由与 README 共用同一份）。 */
export const DEFAULT_HANDOFF_DIR = defaultHandoffDir()

/**
 * `20250107-153012`：本地时间、零填充、以秒为粒度。
 * 秒粒度保证同一会话连续两次交接也拿到不同名字（同秒碰撞由写入层的后缀兜底）。
 */
export function formatStamp(date = new Date()) {
  const value = date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date()
  const pad = (n) => String(n).padStart(2, '0')
  return [
    `${value.getFullYear()}${pad(value.getMonth() + 1)}${pad(value.getDate())}`,
    `${pad(value.getHours())}${pad(value.getMinutes())}${pad(value.getSeconds())}`,
  ].join('-')
}

/** 展开 `~` / `~/x`，其余原样（去首尾空白）。空值返回空串。 */
export function expandHome(value, home = homedir()) {
  if (typeof value !== 'string') return ''
  const text = value.trim()
  if (text === '') return ''
  if (text === '~') return home
  if (text.startsWith('~/') || text.startsWith('~\\')) return join(home, text.slice(2))
  return text
}

/**
 * 解决目录：插件配置 > 环境变量 > 常量默认。
 * 相对路径按项目根解析（默认值是绝对路径，所以不配时永远落在 home 下）。
 */
export function handoffDirFor(input = {}) {
  const env = input.env ?? process.env
  const home = input.home ?? homedir()
  const configured = expandHome(input.config?.handoffDir, home)
  const fromEnv = expandHome(env?.[HANDOFF_DIR_ENV], home)
  const raw = configured !== ''
    ? configured
    : (fromEnv !== '' ? fromEnv : defaultHandoffDir(home))
  if (isAbsolute(raw)) return resolvePath(raw)
  const root = typeof input.projectRoot === 'string' && input.projectRoot !== '' ? input.projectRoot : ''
  return root === '' ? raw : resolvePath(root, raw)
}

/**
 * 解决命名模板。模板非法（缺占位符 / 带路径分隔符 / 带 ..）时退回默认模板
 * 并带上原因，由调用方 warn —— 绝不把「文件名里塞了 ../」这种事带进写盘。
 */
export function handoffFileNameTemplate(input = {}) {
  const env = input.env ?? process.env
  const configured = typeof input.config?.handoffFileName === 'string' ? input.config.handoffFileName.trim() : ''
  const fromEnv = typeof env?.[HANDOFF_FILE_NAME_ENV] === 'string' ? env[HANDOFF_FILE_NAME_ENV].trim() : ''
  const candidate = configured !== '' ? configured : fromEnv
  const template = candidate !== '' ? candidate : DEFAULT_HANDOFF_FILE_NAME
  const missing = HANDOFF_FILE_PLACEHOLDERS.filter((placeholder) => !template.includes(placeholder))
  const pathish = template.includes('/') || template.includes('\\') || template.includes('..')
  if (missing.length > 0 || pathish) {
    return {
      template: DEFAULT_HANDOFF_FILE_NAME,
      fallback: true,
      invalid: template,
      reason: missing.length > 0
        ? `命名模板缺少占位符 ${missing.join(' / ')}`
        : '命名模板不能包含路径分隔符或 ..',
    }
  }
  return { template, fallback: false, invalid: '', reason: '' }
}

/** 填充模板；`{sessionId8}` 取会话 id 前 8 位。没写扩展名时补 `.md`。 */
export function fillHandoffFileName(template, input = {}) {
  const safeTemplate = typeof template === 'string' && template.trim() !== ''
    ? template.trim()
    : DEFAULT_HANDOFF_FILE_NAME
  const stamp = typeof input.stamp === 'string' && input.stamp !== '' ? input.stamp : formatStamp(input.now)
  const sessionId = typeof input.sessionId === 'string' ? input.sessionId : ''
  const filled = safeTemplate
    .split('{stamp}').join(stamp)
    .split('{sessionId8}').join(sessionId8Of(sessionId))
  return filled.toLowerCase().endsWith('.md') ? filled : `${filled}.md`
}

/**
 * 会话标识的前 8 位。宿主给的是 `session-<uuid>`，直接 slice(0,8) 会得到
 * `session-` —— 所有会话同名，时间戳成了唯一的区分。所以先剥掉公共前缀，
 * 再取 8 位；剥完为空就退回原 id 前 8 位。
 */
export function sessionId8Of(sessionId) {
  const raw = typeof sessionId === 'string' ? sessionId.trim() : ''
  if (raw === '') return 'nosession'
  const stripped = raw.replace(/^session-/, '')
  const tail = stripped === '' ? raw : stripped
  return tail.slice(0, 8)
}

/** `handoff-a.md` → `handoff-a-2.md`（保留扩展名，插在最后一个 dot 之前）。 */
function suffixed(fileName, attempt) {
  const match = /^(.*?)(\.[^.]*)?$/.exec(fileName)
  const stem = match?.[1] ?? fileName
  const ext = match?.[2] ?? ''
  return `${stem}-${attempt}${ext}`
}

/**
 * 原子写一份提示词文件。目录不存在先建；目标已存在就换后缀，绝不覆盖。
 *
 * @param {object} input
 * @param {string} input.dir 绝对目录
 * @param {string} input.fileName 已填好占位符的文件名
 * @param {string} input.body 文件正文
 * @returns {Promise<{file:string,dir:string,fileName:string,bytes:number,createdDir:boolean}>}
 */
export async function writeHandoffFile(input = {}) {
  const dir = typeof input.dir === 'string' ? input.dir.trim() : ''
  if (dir === '') throw new Error('交接提示词目录未配置（handoffDir 为空，且环境变量未设置）')
  const fileName = typeof input.fileName === 'string' && input.fileName.trim() !== ''
    ? input.fileName.trim()
    : fillHandoffFileName(DEFAULT_HANDOFF_FILE_NAME, input)
  const body = typeof input.body === 'string' ? input.body : ''
  if (body === '') throw new Error('交接提示词正文为空，拒绝写出空文件')

  const createdDir = !existsSync(dir)
  await mkdir(dir, { recursive: true })

  let target = join(dir, fileName)
  let attempt = 1
  while (existsSync(target)) {
    attempt += 1
    if (attempt > 999) throw new Error(`交接提示词文件名冲突过多：${target}`)
    target = join(dir, suffixed(fileName, attempt))
  }

  const tmp = `${target}.${process.pid}.${Date.now().toString(36)}.tmp`
  await writeFile(tmp, body, 'utf8')
  try {
    await rename(tmp, target)
  } catch (error) {
    // rename 失败（目标被占用/跨卷）时把半截 tmp 收掉，别在目录里留垃圾
    await unlink(tmp).catch(() => {})
    throw error
  }
  return { file: target, dir, fileName: basename(target), bytes: Buffer.byteLength(body), createdDir }
}

/** 台账路径：`<交接提示词目录>/handoffs.jsonl`，与提示词文件放一起。 */
export function ledgerPathFor(dir) {
  const base = typeof dir === 'string' ? dir.trim() : ''
  if (base === '') throw new Error('交接提示词目录为空，无法定位台账')
  return join(base, HANDOFF_LEDGER_FILE)
}

/**
 * 追加一条交接台账。这是「路径回写会话记录」的落点之一：新会话拿到的
 * 交接文档里也有同一路径，两边可互相核对。
 */
export async function recordHandoffFile(input = {}) {
  const ledger = ledgerPathFor(input.dir)
  await mkdir(dirname(ledger), { recursive: true })
  const entry = JSON.stringify(input.entry ?? {})
  await appendFile(ledger, `${entry}\n`, 'utf8')
  return ledger
}

/** 读回台账（最新 limit 条）；文件不存在或行坏了都只是跳过。 */
export async function readHandoffRecords(dir, limit = 10) {
  let ledger
  try {
    ledger = ledgerPathFor(dir)
  } catch {
    return []
  }
  let text
  try {
    text = await readFile(ledger, 'utf8')
  } catch {
    return []
  }
  const rows = text
    .split('\n')
    .filter((line) => line.trim() !== '')
    .slice(-Math.max(1, limit))
  const records = []
  for (const line of rows) {
    try {
      const parsed = JSON.parse(line)
      if (parsed !== null && typeof parsed === 'object') records.push(parsed)
    } catch {
      // 半截行/手改行跳过即可，台账不是权威状态
    }
  }
  return records
}

/** 最新一条台账（没有则 undefined）。 */
export async function latestHandoffRecord(dir) {
  const records = await readHandoffRecords(dir, 1)
  return records[0]
}

/**
 * 给 status 路由和文档用：解析结果 + 每一层的来源（配置/环境变量/默认）。
 * 只读，不建目录、不写盘 —— 面板刷新不该有副作用。
 */
export function describeHandoffStorage(input = {}) {
  const env = input.env ?? process.env
  const home = input.home ?? homedir()
  const configuredDir = typeof input.config?.handoffDir === 'string' ? input.config.handoffDir.trim() : ''
  const envDir = typeof env?.[HANDOFF_DIR_ENV] === 'string' ? env[HANDOFF_DIR_ENV].trim() : ''
  const configuredName = typeof input.config?.handoffFileName === 'string' ? input.config.handoffFileName.trim() : ''
  const envName = typeof env?.[HANDOFF_FILE_NAME_ENV] === 'string' ? env[HANDOFF_FILE_NAME_ENV].trim() : ''
  const naming = handoffFileNameTemplate({ config: input.config, env })
  return {
    dir: handoffDirFor({ config: input.config, projectRoot: input.projectRoot, env, home }),
    dirSource: configuredDir !== '' ? 'config' : (envDir !== '' ? 'env' : 'default'),
    template: naming.template,
    templateSource: naming.fallback ? 'default' : (configuredName !== '' ? 'config' : (envName !== '' ? 'env' : 'default')),
    templateFallback: naming.fallback,
    templateReason: naming.reason,
    dirEnv: HANDOFF_DIR_ENV,
    fileNameEnv: HANDOFF_FILE_NAME_ENV,
  }
}
