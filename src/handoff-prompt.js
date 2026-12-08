/**
 * 交接提示词：把「最后一轮要求 + 这一轮已经得出的结论」变成一份可独立阅读的
 * Markdown，落盘，并把路径回写进交接文档与项目台账。
 *
 * 为什么不是把旧归档原样传下去：新会话真正需要的是「现在要干什么、已经到哪、
 * 别碰什么」，而不是几百条事件。这份提示词就是**交接的入口**：文件可读、可
 * 粘、可追溯；完整上下文仍然在 .dsh-archive 的 JSON 里，需要细节时按路径回查。
 *
 * 四节骨架是硬要求（最后一轮要求原文 / 已达成结论 / 未完成·约束 / 下一步起始
 * 提示词）。模型返回的小节标题可以不一样，{@link parsePromptSections} 会按语义
 * 认；认不出或缺节时按缺省模板补，绝不整段丢弃模型输出。
 *
 * 失败一律 fail-open：模型挂了、目录不可写，只 warn，交接主流程照常继续。
 */

import { promptMaterial } from './digest.js'
import { cut } from './salient.js'
import { DEFAULT_SUMMARY_TIMEOUT_MS, modelText } from './summarizer.js'
import {
  fillHandoffFileName,
  handoffDirFor,
  handoffFileNameTemplate,
  recordHandoffFile,
  writeHandoffFile,
} from './handoff-file.js'

/** 文件首行标题。 */
export const HANDOFF_PROMPT_TITLE = '# 交接提示词'

/** 四节缺省标题（模型输出可换标题，语义要能对上）。 */
export const HANDOFF_PROMPT_SECTIONS = Object.freeze({
  lastRequest: '## 最后一轮要求',
  done: '## 已达成结论',
  todo: '## 未完成 / 约束',
  next: '## 下一步起始提示词',
})

/** 生成提示词正文的那次模型调用用的指令。 */
export const HANDOFF_PROMPT_INSTRUCTION = `你是「会话交接提示词」的撰写者。目标：一个完全没有上下文的新会话只看你写的这份 Markdown，就能接着把活干完——不跑偏、不重做、不跳步。

严格输出下面四节，标题逐字照抄，不要加别的顶层小节，不要用代码围栏包住整篇：

${HANDOFF_PROMPT_TITLE}
${HANDOFF_PROMPT_SECTIONS.lastRequest}
${HANDOFF_PROMPT_SECTIONS.done}
${HANDOFF_PROMPT_SECTIONS.todo}
${HANDOFF_PROMPT_SECTIONS.next}

要求：
- 「最后一轮要求」：把素材里【最后一轮用户要求·原文】一字不改地放进去；不总结、不润色、不翻译。
- 「已达成结论」：3–6 条短句，只写**已经确认的事实**（确实改过的文件、确实跑过的命令与结果、素材里明确写下的决定）。素材里没有证据的推测不要放这里；不要把素材里的评审/讨论文字当成结论搬运。素材里带「建议 / 待定 / 值得考虑 / 可以考虑」字样的内容**一律不进本节**，放进「未完成 / 约束」——本节只留事实，建议与待定项必须显式分开，否则新会话会把建议当事实接着写。
- 「未完成 / 约束」：待办清单 + 不能违反的限制（用户红线、环境限制、失败过的尝试）。如果存在**必须先落盘的前置产物**（比如某个脚本/基线文件），明确写「先做 A，再做 B；不要跳过 A 直接做 B」——这是防止新会话跳步跑偏的关键。待办按顺序列成 1. 2. 3.，不许并列成菜单。
- 「下一步起始提示词」：一整段可以直接粘到新会话输入框的话，**第一句必须是前置校验**：动手前先核对 git status、项目测试、以及上一轮声称已落盘的产物是否真的存在（必要时读归档确认状态），核对通过后再动手。之后写目标、当前状态、**接下来 1–3 步（按顺序）**、验证方式，并说明旧上下文归档在哪。只给一个明确动作，不要给菜单。
- 不写密钥/token，不贴完整系统提示词，不编造素材里没有的事实；总长控制在 1200 字以内。`

/** 交接文档末尾的「文件在哪」小节标题。 */
export const HANDOFF_FILE_SECTION = '## 交接提示词文件'

/** 小节标题 → 内部键。顺序敏感：先认「最后一轮」，再「下一步」。 */
function sectionKeyOf(title) {
  const text = String(title ?? '').replace(/[\s*_`]/g, '')
  if (/最后一轮|最后要求|最后一?条要求|lastrequest/i.test(text)) return 'lastRequest'
  if (/已达成结论|已确认|结论|做到哪|done|conclusion/i.test(text)) return 'done'
  if (/未完成|约束|待办|限制|todo|constraint|remaining/i.test(text)) return 'todo'
  if (/下一步|起始提示词|起始|next|starting/i.test(text)) return 'next'
  return undefined
}

/**
 * 解析模型返回的 Markdown。认得出几节就取几节；一节都认不出时把整段原文
 * 扔进 `raw`，由调用方补进「已达成结论」—— 不允许静默丢掉模型输出。
 */
export function parsePromptSections(text) {
  if (typeof text !== 'string' || text.trim() === '') return { matched: 0, raw: '' }
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  const buckets = { lastRequest: [], done: [], todo: [], next: [] }
  const found = new Set()
  let current
  for (const line of lines) {
    const heading = /^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line)
    if (heading !== null) {
      const key = sectionKeyOf(heading[2])
      if (key !== undefined) {
        current = key
        found.add(key)
        continue
      }
      // 一级标题（通常是「# 交接提示词」）只是外壳，丢掉；更低级别的未知
      // 标题视为当前小节的子标题，原样留在正文里。
      if (heading[1].length === 1) {
        current = undefined
        continue
      }
      if (current !== undefined) buckets[current].push(line)
      continue
    }
    if (current !== undefined) buckets[current].push(line)
  }
  if (found.size === 0) return { matched: 0, raw: text.trim() }
  const trimBlock = (list) => list.join('\n').replace(/^\n+|\n+$/g, '')
  return {
    matched: found.size,
    raw: '',
    lastRequest: trimBlock(buckets.lastRequest),
    done: trimBlock(buckets.done),
    todo: trimBlock(buckets.todo),
    next: trimBlock(buckets.next),
  }
}

/** 用比内容里最长反引号串更长的围栏，保证原文不被提前截断。 */
function fenced(text) {
  const longest = [...String(text).matchAll(/`+/g)].reduce((max, match) => Math.max(max, match[0].length), 0)
  const fence = '`'.repeat(Math.max(3, longest + 1))
  return `${fence}text\n${text}\n${fence}`
}

function bulletLines(items) {
  const lines = []
  for (const item of Array.isArray(items) ? items : []) {
    const text = typeof item === 'string' ? item.trim() : ''
    if (text === '') continue
    lines.push(`- ${text}`)
  }
  return lines
}

function sectionTitleText(title, fallback) {
  const text = typeof title === 'string' ? title.trim() : ''
  return text === '' ? fallback : `「${text}」`
}

/**
 * 拼出最终文件正文。最后一轮要求**永远**用源会话原文（模型那节只作为
 * 兜底参考），保证「原文照抄」这条不被模型的改写能力破坏。
 *
 * @param {object} input
 * @param {object} [input.lastRequestRaw] `{turn, text}`，来自 handoff.js 的 lastUserRequest
 * @param {object} [input.model] {@link parsePromptSections} 的结果
 * @param {object} [input.digest] 本地/模型摘要 `{headline,bullets,next,guard}`
 * @param {object} [input.facts] {@link collectHandoffInput} 的产物
 * @param {string} [input.title] 源会话标题
 * @param {string} [input.sourceSessionId]
 * @param {string} [input.newSessionId]
 * @param {string} [input.archivePath] 旧上下文的 JSON 归档绝对路径
 * @param {Date} [input.now]
 * @returns {string}
 */
export function composeHandoffPrompt(input = {}) {
  const facts = input.facts !== null && typeof input.facts === 'object' ? input.facts : {}
  const digest = input.digest !== null && typeof input.digest === 'object' ? input.digest : {}
  const model = input.model !== null && typeof input.model === 'object' ? input.model : {}
  const now = input.now instanceof Date && !Number.isNaN(input.now.getTime()) ? input.now : new Date()
  const raw = input.lastRequestRaw ?? facts.lastRequestRaw
  const rawText = raw !== null && typeof raw === 'object' && typeof raw.text === 'string' ? raw.text : ''
  const rawTurn = raw !== null && typeof raw === 'object' && Number.isFinite(raw.turn) ? raw.turn : undefined
  const title = typeof input.title === 'string' && input.title.trim() !== '' ? input.title.trim() : (facts.title ?? '')
  const archivePath = typeof input.archivePath === 'string' ? input.archivePath : ''

  const stamp = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')} ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}:${String(now.getSeconds()).padStart(2, '0')}`

  const header = [
    HANDOFF_PROMPT_TITLE,
    '',
    `> 源会话 \`${input.sourceSessionId ?? facts.sourceSessionId ?? ''}\` · ${stamp}${title === '' ? '' : ` · ${title}`}`,
    input.newSessionId === undefined ? undefined : `> 新会话 \`${input.newSessionId}\``,
    archivePath === '' ? undefined : `> 旧上下文完整归档：\`${archivePath}\``,
    `> 本文件由 dsh-context-bridge 在交接时生成；最后一轮要求为原文，结论来自摘要。`,
  ].filter((line) => line !== undefined)

  // ── 最后一轮要求：原文，不改写 ──
  let lastRequestBody
  if (rawText.trim() !== '') {
    lastRequestBody = [
      rawTurn === undefined ? '' : `（第 ${rawTurn} 轮 · 原文照抄，未做任何改写）`,
      '',
      fenced(rawText),
    ].filter((line, index) => !(index === 0 && line === '')).join('\n')
  } else if (typeof model.lastRequest === 'string' && model.lastRequest.trim() !== '') {
    lastRequestBody = `（源会话没有取到用户原文，下面这段来自模型整理，可信度低于原文）\n\n${model.lastRequest.trim()}`
  } else {
    lastRequestBody = '（源会话没有留下用户消息原文；请读归档确认任务目标）'
  }

  // ── 已达成结论：模型优先，其次**最后一轮结论原文**，再本地摘要，最后兜底 ──
  // 结论原文（facts.conclusion）是「这一轮到底做成了什么」的一手材料，比
  // 本地摘要的关键词打分可靠得多：模型没参与时，本地摘要只剩「改动集中在 X」
  // 这类碎片，新会话照着碎片干活必然跑偏。结论原文在，碎片就永远排不到第一。
  let doneBody = typeof model.done === 'string' ? model.done.trim() : ''
  if (doneBody === '' && typeof model.raw === 'string' && model.raw.trim() !== '') {
    doneBody = model.raw.trim()
  }
  if (doneBody === '') {
    const conclusion = typeof facts.conclusion === 'string' ? facts.conclusion.trim() : ''
    if (conclusion !== '') {
      const allowance = 1600
      const clipped = conclusion.length > allowance ? `${conclusion.slice(0, allowance)}…` : conclusion
      // 结论原文是事实与建议的混排（模型没参与时无法逐条拆分）：显式标注，
      // 让新会话把「建议/待定」当参考而不是当事实——防误导的结构性护栏。
      doneBody = `> 本节为上一轮回复原文，事实与建议可能混排：表格/命令结果为已确认事实，带「建议/待定/值得考虑」字样的内容仅供参考，动手前先核对状态。\n\n${clipped}`
    }
  }
  if (doneBody === '') {
    const bullets = bulletLines(digest.bullets)
    doneBody = bullets.length > 0 ? bullets.join('\n') : ''
  }
  if (doneBody === '') {
    const headline = typeof digest.headline === 'string' ? digest.headline.trim() : ''
    doneBody = headline === '' ? '（没有提炼出已确认的结论；改动清单与命令记录见归档）' : `- ${headline}`
  }

  // ── 未完成 / 约束 ──
  let todoBody = typeof model.todo === 'string' ? model.todo.trim() : ''
  if (todoBody === '') {
    const lines = []
    // 待办按顺序列成编号步骤，不并列成菜单：真实事故里新会话把「下一步」当
    // 菜单挑了一条最像的走，跳过了前置产物。顺序必须显式。
    const steps = (Array.isArray(digest.next) ? digest.next : [])
      .map((item) => (typeof item === 'string' ? item.trim() : ''))
      .filter((item) => item !== '')
      .slice(0, 6)
    if (steps.length > 0) {
      lines.push('待办（按顺序做，不要跳步；前置产物先落盘）：')
      steps.forEach((item, index) => lines.push(`${index + 1}. ${item}`))
    }
    const guard = bulletLines(digest.guard)
    if (guard.length > 0) {
      if (lines.length > 0) lines.push('')
      lines.push('不能违反：', ...guard)
    }
    todoBody = lines.join('\n')
  }
  if (todoBody === '') todoBody = '（没有明确的未完成项；以「最后一轮要求」为准）'

  // ── 下一步起始提示词：可以直接粘进新会话的一段话 ──
  let nextBody = typeof model.next === 'string' ? model.next.trim() : ''
  if (nextBody === '') {
    const headline = typeof digest.headline === 'string' && digest.headline.trim() !== ''
      ? digest.headline.trim()
      : sectionTitleText(title, '上一轮未完成的工作')
    const doneSummary = doneBody.replace(/\n/g, ' ').slice(0, 300)
    const steps = Array.isArray(digest.next) && digest.next.length > 0
      ? digest.next.slice(0, 3).join('；')
      : '先读归档，确认仓库现状，再决定第一步'
    const parts = [
      `接着做${headline === '上一轮未完成的工作' ? '上一轮没做完的工作' : `「${headline}」`}。`,
      // 前置校验排最前：真实事故里新会话拿着最新评审意见直接往下写，跳过了
      // 本该先落盘的前置产物。动作必须排在核对之后。
      '前置校验（动手前必做）：先核对 git status 与项目测试，确认基线没被破坏；再核对上一轮声称已落盘的产物是否真的存在（必要时读归档确认状态）。核对不通过先停下补齐，不要带着不确定的状态往下写。',
      rawText.trim() === '' ? '' : `上一轮的要求是：${rawText.trim().slice(0, 300)}`,
      doneSummary === '' ? '' : `目前已经确认的进展：${doneSummary}。`,
      `接下来按顺序做：${steps}。`,
      '改完按项目既有方式验证。',
      archivePath === '' ? '' : `更早的上下文完整归档在 \`${archivePath}\`，需要细节时读它。`,
    ].filter((part) => part !== '')
    nextBody = parts.join('')
  }

  return [
    ...header,
    '',
    HANDOFF_PROMPT_SECTIONS.lastRequest,
    '',
    lastRequestBody,
    '',
    HANDOFF_PROMPT_SECTIONS.done,
    '',
    doneBody,
    '',
    HANDOFF_PROMPT_SECTIONS.todo,
    '',
    todoBody,
    '',
    HANDOFF_PROMPT_SECTIONS.next,
    '',
    nextBody,
    '',
  ].join('\n')
}

/** 交接文档末尾的「文件路径」小节：回写会话的那一半。 */
export function handoffFileSection(file, extra = {}) {
  const lines = [HANDOFF_FILE_SECTION, '', `- 路径：\`${file}\``]
  if (typeof extra.source === 'string' && extra.source !== '') lines.push(`- 正文来源：${extra.source}`)
  if (extra.bytes !== undefined) lines.push(`- 大小：${extra.bytes} bytes`)
  lines.push('- 说明：本次交接的提示词正文已落盘；同一会话重复交接会生成新文件，不覆盖旧的。')
  if (typeof extra.ledger === 'string' && extra.ledger !== '') lines.push(`- 台账：\`${extra.ledger}\``)
  return lines.join('\n')
}

/** 把摘要压成给模型看的补充素材（不超过一小段）。 */
function digestMaterial(digest, facts = {}) {
  if (digest === null || typeof digest !== 'object') return ''
  const lines = []
  if (typeof digest.headline === 'string' && digest.headline.trim() !== '') lines.push(`主线：${digest.headline.trim()}`)
  if (Array.isArray(digest.bullets) && digest.bullets.length > 0) lines.push(`已确认结论：${digest.bullets.slice(0, 6).join('；')}`)
  if (Array.isArray(digest.next) && digest.next.length > 0) lines.push(`待办：${digest.next.slice(0, 4).join('；')}`)
  if (Array.isArray(digest.guard) && digest.guard.length > 0) lines.push(`约束：${digest.guard.slice(0, 4).join('；')}`)
  // 最后一轮的最终回复原文：模型写「已达成结论」时的一手材料，比摘要碎片可靠。
  const conclusion = typeof facts.conclusion === 'string' ? facts.conclusion.trim() : ''
  if (conclusion !== '') lines.push(`【最后一轮助手结论·原文】\n${cut(conclusion, 1200)}`)
  return lines.join('\n')
}

/**
 * 一次交接的完整编排：模型生成 → 拼装 → 原子落盘 → 台账 → 日志。
 *
 * 任何一步失败都只 warn 并返回 `{ok:false}`；调用方（runHandoff）拿到 ok:false
 * 后照原样投递交接文档，主流程不受影响。
 *
 * @param {object} ctx 宿主 context（只用到 llm）
 * @param {object} input
 * @param {object} input.facts collectHandoffInput 的产物（含 lastRequestRaw/todos/recent/...）
 * @param {object} [input.digest] 本次交接用的摘要
 * @param {object} [input.route] {provider,model,reasoningEffort} 来自 resolveAgentOptions
 * @param {object} [input.config] 项目配置
 * @param {string} input.projectRoot
 * @param {string} input.sourceSessionId
 * @param {string} [input.newSessionId]
 * @param {string} [input.archivePath]
 * @param {Date} [input.now]
 * @param {object} [input.env]
 * @param {string} [input.home]
 * @param {object} [input.logger] 默认取 ctx.logger
 * @returns {Promise<{ok:boolean,file?:string,dir?:string,fileName?:string,bytes?:number,source?:string,ledger?:string,reason?:string,createdDir?:boolean}>}
 */
export async function generateHandoffPromptFile(ctx, input = {}) {
  const logger = input.logger ?? ctx?.logger
  const config = input.config !== null && typeof input.config === 'object' ? input.config : {}
  const facts = input.facts !== null && typeof input.facts === 'object' ? input.facts : {}
  const now = input.now instanceof Date && !Number.isNaN(input.now.getTime()) ? input.now : new Date()

  // 目录与命名：配置 > 环境变量 > 常量默认；模板不合法时退回默认并留痕。
  let dir
  try {
    dir = handoffDirFor({ config, projectRoot: input.projectRoot, env: input.env, home: input.home })
  } catch (error) {
    logger?.warn?.(`[dsh-context-bridge] 交接提示词目录解析失败（交接继续）：${String(error)}`)
    return { ok: false, reason: 'dir' }
  }
  const naming = handoffFileNameTemplate({ config, env: input.env })
  if (naming.fallback) {
    logger?.warn?.(`[dsh-context-bridge] 交接提示词命名模板不合法，改用默认模板：${naming.reason}（原模板：${naming.invalid}）`)
  }
  const sessionForName = input.sourceSessionId ?? facts.sourceSessionId ?? input.newSessionId ?? ''
  const fileName = fillHandoffFileName(naming.template, { sessionId: sessionForName, now })

  // ── 模型生成：失败静默回退本地拼装 ──
  const material = [
    promptMaterial(facts),
    digestMaterial(input.digest, facts),
    typeof input.archivePath === 'string' && input.archivePath !== '' ? `【旧上下文归档】${input.archivePath}` : '',
  ].filter((part) => part.trim() !== '').join('\n\n')

  let modelSections
  let source = 'local'
  if (material.trim() !== '') {
    const timeoutMs = Number.isFinite(config.summarizer?.timeoutMs) && config.summarizer.timeoutMs > 0
      ? config.summarizer.timeoutMs
      : DEFAULT_SUMMARY_TIMEOUT_MS
    const text = await modelText(ctx, {
      route: input.route,
      prompt: HANDOFF_PROMPT_INSTRUCTION,
      material,
      timeoutMs,
      sessionId: 'dsh-context-bridge-handoff-prompt',
      warnMessage: '交接提示词生成失败，回退本地拼装',
      timeoutLabel: '交接提示词生成',
      logger,
    })
    if (text !== undefined) {
      modelSections = parsePromptSections(text)
      source = modelSections.matched > 0 ? 'llm' : 'local'
    }
  }

  const body = composeHandoffPrompt({
    lastRequestRaw: facts.lastRequestRaw,
    model: modelSections,
    digest: input.digest,
    facts,
    title: facts.title,
    sourceSessionId: input.sourceSessionId,
    newSessionId: input.newSessionId,
    archivePath: input.archivePath,
    now,
  })

  // ── 落盘：原子写，失败 fail-open ──
  let written
  try {
    written = await writeHandoffFile({ dir, fileName, body })
  } catch (error) {
    logger?.warn?.(`[dsh-context-bridge] 交接提示词写盘失败（交接继续）：${String(error)}`)
    return { ok: false, reason: 'write', dir, fileName }
  }

  // ── 台账：写不进去只 warn（路径已落盘，会话文档里仍会带上它）──
  let ledger
  try {
    ledger = await recordHandoffFile({
      dir: written.dir,
      entry: {
        at: now.toISOString(),
        source_session_id: input.sourceSessionId ?? '',
        new_session_id: input.newSessionId ?? '',
        file: written.file,
        dir: written.dir,
        bytes: written.bytes,
        source,
      },
    })
  } catch (error) {
    logger?.warn?.(`[dsh-context-bridge] 交接提示词台账写入失败（交接继续）：${String(error)}`)
  }

  logger?.info?.(`[dsh-context-bridge] 交接提示词已生成：${written.file}（来源：${source}，${written.bytes} bytes）`)
  return {
    ok: true,
    file: written.file,
    dir: written.dir,
    fileName: written.fileName,
    bytes: written.bytes,
    source,
    ledger,
    createdDir: written.createdDir,
  }
}
