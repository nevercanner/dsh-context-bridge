/**
 * 交接文档构建 —— 纯函数，无宿主依赖，可单独测试。
 *
 * 输入是已经收集好的「事实」：
 *   · 项目根、当前会话标题
 *   · 未完成/进行中的待办（来自 todo/write 事件；本机 tool-todo 未启用时为空）
 *   · 上下文摘要（宿主 compaction 的 summary；compaction 未启用时为空）
 *   · 关键信息（salient.js 提取的路径/命令/错误/约束/结论）
 *   · 压缩摘要（digest.js 的 headline/bullets/next/guard，本地或模型生成）
 *   · 最近若干轮的「用户要什么 / 助手做了什么」
 *   · **用户最近几条原始要求**（逐字保留 —— 待办和摘要都可能为空，只有这个是必有的）
 *   · 最近调用过的工具（证明「做到哪」而不是只说「做完了」）
 *   · 旧上下文归档文件路径 + 关键事件 seq（新会话可 read 它拿全文）
 *
 * 输出是一份 Markdown。设计目标是 **新会话第一屏就有用**：
 *
 *   ┌ 一句话主线          ← 20 字以内说清这活在干嘛
 *   ├ 已经做到哪 / 下一步  ← 各 ≤6 条，只留有证据的
 *   ├ 关键事实            ← 文件/命令/错误/约束，一行一条带次数
 *   ├ 最近几轮            ← 只有最近 3 轮，且每轮压成一行
 *   ├ 用户原始要求        ← 逐字，防「待办为空 = 任务丢失」
 *   └ 归档指针            ← 路径 + seq，细节全在文件里
 *
 * 字数预算是硬约束：多出来的东西**全部留在归档里**，交接文档不是会话副本。
 *
 * 为什么要在文档里放「原始要求」：真实事件形状是
 *   user/message → { content: [...] }        （**没有** turn 字段）
 *   assistant/message → { turn, step, message }
 *   turn/start|turn/end → { turn }
 * 早先的实现只认 message 事件自带的 data.turn，用户消息因此被整段丢掉，
 * 交接文档每次都只剩一句「源会话没有留下明确的当前任务」——新会话等于从零开始。
 * 现在轮次由 turn/start 推出，消息按当时的轮次归位；再不济也会逐字带上原始要求。
 */

import { factSections, salientFacts } from './salient.js'

const SECTION = {
  headline: '## 一句话',
  lastRequest: '## 最后一轮要求（原文 · 照做）',
  lastRequestRef: '## 最后一轮要求（引用 · 摘要）',
  conclusion: '## 上一轮结论（原文 · 完稿）',
  state: '## 已经做到哪',
  todo: '## 下一步',
  facts: '## 关键事实',
  requests: '## 更早的用户要求（供参考）',
  recent: '## 最近几轮',
  avoid: '## 注意事项',
}

/** 交接文档的默认字数预算（正文，不含归档指针行）。超出时按节裁剪。 */
export const DEFAULT_DOC_BUDGET = 3000

function clip(text, limit) {
  const value = String(text ?? '').replace(/\r/g, '').trim()
  if (value.length <= limit) return value
  return `${Array.from(value).slice(0, Math.max(0, limit - 1)).join('')}…`
}

function oneLine(text) {
  return String(text ?? '')
    .replace(/\r/g, '')
    .replace(/[ \t]*\n[ \t]*/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim()
}

/**
 * headline 是否就是最后一轮原文本身（可能只是被截断/压过换行）。
 * 是的话「一句话」节再写一遍等于把同一句话贴两遍 —— 直接跳过那一节。
 */
function sameMainline(headline, raw) {
  const norm = (value) =>
    String(value ?? '')
      .replace(/[\r\n\t]/g, '')
      .replace(/[\s，。！？、；：,.!?;:"'「」『』（）()]/g, '')
      .toLowerCase()
  const a = norm(headline)
  const b = norm(raw)
  if (a.length < 4 || b.length < 4) return false
  return a === b || b.startsWith(a) || a.startsWith(b)
}

/** 取一条消息事件里的纯文本：兼容 data.content（user/message）与 data.message.content（assistant/message）。 */
export function messageText(row) {
  const content = row?.data?.message?.content ?? row?.data?.content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
    .trim()
}

/** 从 todo/write 事件的 data 里读待办（宿主形状：{ todos: [{content,status}] }）。 */
export function todosFromEvents(events) {
  let latest
  for (const row of events) {
    if (row?.type !== 'todo/write') continue
    const list = row?.data?.todos
    if (Array.isArray(list)) latest = list
  }
  if (latest === undefined) return []
  return latest
    .filter((item) => item && typeof item.content === 'string')
    .map((item) => ({
      content: oneLine(item.content),
      status: ['completed', 'in_progress', 'pending'].includes(item.status) ? item.status : 'pending',
    }))
}

/** 取最后一条上下文摘要（compaction/summary 的 summary 是一个 content 数组）。 */
export function latestCompactionSummary(events) {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const row = events[i]
    if (row?.type !== 'compaction/summary') continue
    const blocks = row?.data?.summary
    if (!Array.isArray(blocks)) continue
    const text = blocks
      .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text)
      .join('\n')
      .trim()
    if (text !== '') return text
  }
  return undefined
}

/** 把一段摘要压成「目的 / 结论」两行，避免整段塞进交接文档。 */
export function digestSummary(summary, limit = 1200) {
  if (typeof summary !== 'string' || summary.trim() === '') return []
  const lines = summary
    .split('\n')
    .map((line) => oneLine(line.replace(/^[-*#>\s]+/, '')))
    .filter((line) => line !== '')
  if (lines.length === 0) return []
  const out = []
  let used = 0
  for (const line of lines) {
    if (used > limit) break
    out.push(line)
    used += line.length
  }
  return out
}

/**
 * 给每条消息定轮次。
 *
 * 真实日志里 user/message 只有 content，**没有 turn**；轮次信息只在
 * turn/start、turn/end、assistant/message、tool/call 上。所以这里用
 * turn/start 推着走：遇到 turn/start 就切轮；消息按「当前轮」归位。
 * 完全没有 turn 标记的日志（老格式/测试桩）退化成「一条用户消息 = 一轮」。
 */
export function turnMap(events) {
  const stamps = new Map()
  let current = 0
  let markers = false
  for (const row of events) {
    const declared = typeof row?.data?.turn === 'number' ? row.data.turn : undefined
    if (row?.type === 'turn/start') {
      markers = true
      current = declared ?? current + 1
      continue
    }
    if (declared !== undefined) {
      markers = true
      current = declared
    }
    const type = row?.type
    if (type !== 'user/message' && type !== 'assistant/message') continue
    if (!markers && type === 'user/message') current += 1
    stamps.set(row, current)
  }
  return { stampOf: (row) => stamps.get(row) ?? current, markers }
}

/**
 * 最近几轮的关键动作：每个 turn 取用户第一条文本 + 助手最后一条有内容的文本。
 * 只保留最后 `turns` 轮，防止交接文档自己变成大会话。
 */
export function recentTurns(events, turns = 3) {
  const { stampOf } = turnMap(events)
  const byTurn = new Map()
  for (const row of events) {
    const type = row?.type
    if (type !== 'user/message' && type !== 'assistant/message') continue
    const turn = stampOf(row)
    const text = messageText(row)
    if (text === '') continue
    const slot = byTurn.get(turn) ?? { turn, ask: '', did: '' }
    if (type === 'user/message') {
      // 评审 steer / 时间快照不是用户说的话，别让它占掉这一轮的「问」
      if (slot.ask === '' && !isMachineMessage(row)) slot.ask = oneLine(text)
    } else {
      slot.did = oneLine(text)
    }
    byTurn.set(turn, slot)
  }
  return [...byTurn.values()].sort((left, right) => left.turn - right.turn).slice(-turns)
}

/**
 * 用户最近的原始要求（逐字，只压掉换行与多余空白）。
 * 待办（tool-todo 未启用）和摘要（compaction 未启用）都可能为空，
 * 但用户说过的话一定在日志里 —— 这是交接文档不空的最低保障。
 */
export function userRequests(events, { limit = 3, maxChars = 600 } = {}) {
  const { stampOf } = turnMap(events)
  const out = []
  for (const row of events) {
    if (row?.type !== 'user/message') continue
    if (isMachineMessage(row)) continue
    const text = oneLine(messageText(row))
    if (text === '') continue
    out.push({ turn: stampOf(row), text: clip(text, maxChars) })
  }
  // 全是机器消息时至少留一条最近的，别让「更早的要求」整节凭空消失
  if (out.length === 0) {
    const last = lastUserRequest(events, { allowMachine: true })
    if (last !== undefined) out.push({ turn: last.turn, text: clip(oneLine(last.text), maxChars) })
  }
  return out.slice(-limit)
}

/**
 * 这条 user/message 是「机器说的」还是「人说的」。
 *
 * 宿主会给每轮塞进好几条 user/message，它们**不是**用户的要求：
 *   · `source.kind === 'plugin:dsh-answer-reviewer'` —— 评审模型打回重写的 steer；
 *   · `source.kind === 'time-context'` —— 时间快照（Time sampled while…）；
 *   · `source.kind === 'system' | 'developer'` —— 系统/开发者消息。
 * 以前只看「最后一条 user/message」，于是交接文档开头贴的是
 * 「An independent review model scored your previous reply 38/100…」，
 * 用户真正那句「测试结果怎么样，这次热重载还会崩吗」反而被挤掉。
 *
 * 判定方式是**白名单**：`source.kind === 'user'` 一定是人；没有 source 的
 * 老日志按人处理；只有明确列出的机器 kind 才丢 —— 宁可多留一条，
 * 也不能把用户的原话误删。
 */
const MACHINE_KINDS = new Set(['time-context', 'system', 'developer', 'compaction', 'goal', 'runtime'])
const MACHINE_TEXT = /^(An independent review model scored your previous reply|This is retry \d+ of \d+|Time sampled while preparing turn|Browser time zone for this request|Do not mention this review process)/i

export function isMachineMessage(row) {
  const source = row?.data?.source
  const kind = typeof source?.kind === 'string' ? source.kind : ''
  if (kind === 'user') return false
  if (MACHINE_KINDS.has(kind)) return true
  if (kind.startsWith('plugin:')) return true
  // 没有 source 或未知 kind：按人处理，再用文本特征兜一层
  const head = oneLine(messageText(row)).slice(0, 120)
  return MACHINE_TEXT.test(head)
}

/**
 * 源会话最后一条**助手最终回复**原文（一问一答里那个「答」）。
 *
 * 这是 0.5.0 修的坑：交接发生在 `turn/end`，那一轮的结论已经写进日志，
 * 但文档里只把 `head.did` 塞进「已经做到哪」并被 240 字裁掉；一旦本地摘要
 * 有 bullets，连这 240 字都不进 —— 于是「15 轮时 agent 正在出最终结论，
 * 交接后新会话完全不知道结论是什么」。
 *
 * @returns {{turn:number, step:number, text:string}|undefined}
 */
export function lastAssistantConclusion(events) {
  const list = Array.isArray(events) ? events : []
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const row = list[i]
    if (row?.type !== 'assistant/message') continue
    const text = String(messageText(row) ?? '').replace(/\r/g, '').trim()
    if (text === '') continue
    return {
      turn: Number(row?.data?.turn) || 0,
      step: Number(row?.data?.step) || 0,
      text,
    }
  }
  return undefined
}

/** 最后一轮用户要求单独保留的最大字数；超了就在归档里看全文。 */
const LAST_REQUEST_MAX = 1800

/**
 * 把 harness 注入的样板从用户消息里剥掉，留下用户真正说的话。
 * 这些块每轮都会塞进 user/message（系统规则 / 运行时快照 / 时间戳），
 * 原样贴进交接文档会把真正的任务淹掉。
 */
function stripInjectedBoilerplate(text) {
  let out = String(text ?? '')
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '')
    .replace(/<acp[^>]*>[\s\S]*?<\/acp>/g, '')
  const lines = out.split(/\r?\n/)
  const kept = []
  let skipping = false
  const BOILERPLATE = /^(Current runtime context\.|Time sampled while|Elapsed since|\[model changed:|\[Compressed conversation section\])/
  for (const line of lines) {
    if (BOILERPLATE.test(line.trim())) {
      skipping = true
      continue
    }
    if (skipping) {
      // 跳过注入块到下一个空行（注入块之间以空行分段）
      if (line.trim() === '') skipping = false
      continue
    }
    kept.push(line)
  }
  return kept.join('\n').replace(/^\n+/, '').replace(/\n+$/, '').trim()
}

/**
 * 最后一轮用户消息**原文**：不压换行、不摘要、不改写。
 * 这是新会话最高优先级的输入 —— 摘要可能漏字，原文不会。
 * 返回 { turn, text }；没有用户消息时返回 undefined。
 */
export function lastUserRequest(events, { allowMachine = false } = {}) {
  const { stampOf } = turnMap(events)
  const pick = (skipMachine) => {
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const row = events[i]
      if (row?.type !== 'user/message') continue
      if (skipMachine && isMachineMessage(row)) continue
      const raw = stripInjectedBoilerplate(messageText(row))
      if (raw === '') continue
      return {
        turn: stampOf(row),
        machine: isMachineMessage(row),
        text: raw.length > LAST_REQUEST_MAX ? `${raw.slice(0, LAST_REQUEST_MAX)}\n\n（原文更长，完整内容见上方归档）` : raw,
      }
    }
    return undefined
  }
  // 先找「人说的」；一条都没有（纯自动会话）才退到机器消息，保证文档不空。
  return allowMachine ? (pick(true) ?? pick(false)) : pick(true)
}

/** 从 tool/call 的参数里挑一句最能说明「在干什么」的（命令/路径/查询优先）。 */
function toolHint(raw) {
  if (typeof raw !== 'string') return ''
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    return clip(oneLine(raw), 100)
  }
  if (parsed === null || typeof parsed !== 'object') return ''
  for (const key of ['description', 'command', 'file_path', 'path', 'pattern', 'query', 'prompt', 'url']) {
    const value = parsed[key]
    if (typeof value === 'string' && value.trim() !== '') return clip(oneLine(value), 110)
  }
  const first = Object.values(parsed).find((value) => typeof value === 'string' && value.trim() !== '')
  return typeof first === 'string' ? clip(oneLine(first), 110) : ''
}

/** 最近调用的工具：证明「做到哪」，而不是只写一句「做完了」。 */
export function toolTrail(events, { limit = 12 } = {}) {
  const items = []
  let total = 0
  for (const row of events) {
    if (row?.type !== 'tool/call') continue
    total += 1
    const name = typeof row?.data?.name === 'string' ? row.data.name : 'tool'
    items.push({ name, hint: toolHint(row?.data?.arguments) })
  }
  return { total, items: items.slice(-limit) }
}

/** 一条事件在归档里的位置：能直接定位到 JSON 里第几条的 offset。 */
function eventIndexOf(events, predicate) {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    if (predicate(events[i])) return i
  }
  return undefined
}

/**
 * 这条用户消息本身是不是一份交接文档。
 * 交接链滚动时上一份交接文档常被当作「最后一轮用户原文」贴回，
 * 逐字搬运会让文档逐代膨胀（套娃）；识别后只留引用 + 摘要。
 */
function isHandoffDocument(text) {
  const value = String(text ?? '')
  // 抬头可关（docTitle: ""），所以「不是靠 # 交接文档 认亲」：
  // 归档指针行或两个以上本插件独有的小节标题，任一命中即认定。
  const marks = value.match(/^## (一句话|最后一轮要求|上一轮结论|已经做到哪|下一步|关键事实|最近几轮|注意事项)/gm)
  const marked = Array.isArray(marks) && marks.length >= 2
  const pointer = /旧上下文已完整归档[：:]/.test(value)
  return (/^# 交接文档/m.test(value) && (marked || pointer)) || pointer || marked
}

/** 抽交接文档的「一句话主线」作摘要；抽不到退到首行实质文本。 */
function handoffSummary(text) {
  const lines = String(text ?? '').split(/\r?\n/)
  const i = lines.findIndex((line) => line.trim() === '## 一句话')
  if (i >= 0) {
    for (let j = i + 1; j < Math.min(i + 6, lines.length); j += 1) {
      const m = lines[j].match(/^\*\*(.+?)\*\*/)
      if (m) return clip(oneLine(m[1]), 200)
    }
  }
  const k = lines.findIndex((line) => line.includes('最后一轮要求'))
  if (k >= 0) {
    for (let j = k + 1; j < Math.min(k + 6, lines.length); j += 1) {
      const line = lines[j].trim()
      if (line !== '' && !line.startsWith('>') && !line.startsWith('##')) return clip(oneLine(line), 200)
    }
  }
  return clip(oneLine(text), 200)
}

/**
 * 生成交接文档。
 *
 * @param {object} input
 * @param {string} input.projectRoot 项目根（只用于标题，不读盘）
 * @param {string} [input.title] 源会话标题
 * @param {string} [input.sourceSessionId] 源会话 id
 * @param {string} [input.busName] 会话总线注册名
 * @param {Array} [input.todos] 见 {@link todosFromEvents}
 * @param {string[]} [input.summaryLines] 见 {@link digestSummary}
 * @param {object} [input.facts] 见 {@link salientFacts}（不给就当场从 currentEvents 提取）
 * @param {Array} [input.currentEvents] 原始事件（可选，仅用于补提取关键事实与事件锚点）
 * @param {object} [input.digest] 见 {@link localDigest} / {@link parseDigest}
 * @param {Array} [input.recent] 见 {@link recentTurns}
 * @param {Array} [input.requests] 见 {@link userRequests}（更早的要求，供参考）
 * @param {{turn:number, text:string}} [input.lastRequestRaw] 见 {@link lastUserRequest}（最后一轮原文，不传则从 currentEvents 现取）
 * @param {{total:number, items:Array}} [input.toolTrail] 见 {@link toolTrail}
 * @param {string} [input.archivePath] 旧上下文归档文件
 * @param {number} [input.eventCount] 归档里的事件数
 * @param {number} [input.turnCount] 源会话轮数
 * @param {number} [input.todoLimit] 最多列出几条待办
 * @param {number} [input.budget] 正文字数预算
 * @returns {string}
 */
export function buildHandoff(input) {
  const {
    projectRoot = '',
    title = '',
    sourceSessionId = '',
    busName = '',
    todos = [],
    summaryLines = [],
    recent = [],
    requests = [],
    lastRequestRaw = undefined,
    toolTrail: trail = undefined,
    archivePath = '',
    eventCount = 0,
    turnCount = 0,
    todoLimit = 8,
    budget = DEFAULT_DOC_BUDGET,
    docTitle = 'session',
    conclusion = undefined,
  } = input ?? {}

  // 预算要先生效：下面「上一轮结论」留多长取决于它
  const max = Number.isFinite(budget) && budget > 400 ? budget : DEFAULT_DOC_BUDGET

  const events = Array.isArray(input?.currentEvents) ? input.currentEvents : undefined
  const facts =
    input?.facts !== null && typeof input?.facts === 'object'
      ? input.facts
      : events === undefined
        ? {}
        : salientFacts(events)
  const digest = input?.digest !== null && typeof input?.digest === 'object' ? input.digest : undefined
  // 最后一轮要求：优先用调用方显式给的原文；没给就从原始事件里现取。
  // 只有 text 非空才算数 —— 宿主日志里 user/message 可能是纯系统注入。
  const rawRequest =
    lastRequestRaw !== null && typeof lastRequestRaw === 'object' && typeof lastRequestRaw.text === 'string' && lastRequestRaw.text.trim() !== ''
      ? lastRequestRaw
      : events !== undefined
        ? lastUserRequest(events)
        : undefined

  const name = String(projectRoot).split(/[\\/]/).filter(Boolean).pop() ?? ''
  const lines = []

  // 抬头全区（三种写法）：
  //   · 'session'（默认）：直接用**原会话的名字** —— 侧边栏手动名（busName）优先，
  //     其次会话标题。两个都没有就不输出抬头（读者已经知道这是交接来的，不需要
  //     一句「# 交接文档」来提示）。
  //   · 空字符串 / false：不输出抬头。
  //   · 其它文本：`# <文本>：<项目名>`。
  // 抬头对逻辑零依赖：isHandoffDocument 认归档指针与小节结构，不认这一行。
  const titleSpec = docTitle === undefined ? 'session' : docTitle
  let heading = ''
  let headingFromTitle = false
  if (typeof titleSpec === 'string') {
    const raw = titleSpec.trim()
    if (raw === 'session') {
      const own = oneLine(busName) || oneLine(title)
      if (own !== '') {
        heading = clip(own, 80)
        headingFromTitle = oneLine(title) === heading
      }
    } else if (raw !== '') {
      heading = `${raw}${name === '' ? '' : `：${name}`}`
    }
  }
  if (heading !== '') {
    lines.push(`# ${heading}`)
    lines.push('')
  }
  const origin = []
  if (title !== '' && !headingFromTitle) origin.push(`来自会话「${clip(oneLine(title), 60)}」`)
  if (sourceSessionId !== '') origin.push(`\`${sourceSessionId}\``)
  if (busName !== '') origin.push(`总线名 \`${busName}\``)
  if (origin.length > 0) {
    lines.push(`> ${origin.join(' · ')}`)
    lines.push('')
  }
  const scale = []
  if (turnCount > 0) scale.push(`${turnCount} 轮`)
  if (eventCount > 0) scale.push(`${eventCount} 条事件`)
  if (archivePath !== '') {
    lines.push(`> 旧上下文已完整归档：\`${clip(archivePath, 300)}\`${scale.length > 0 ? `（${scale.join(' / ')}）` : ''}`)
    if (events !== undefined && events.length > 0) {
      const anchors = []
      const lastUser = eventIndexOf(events, (row) => row?.type === 'user/message')
      const lastTool = eventIndexOf(events, (row) => row?.type === 'tool/result' || row?.type === 'tool/call')
      const firstTurn = eventIndexOf(events, (row) => row?.type === 'turn/start')
      if (firstTurn !== undefined) anchors.push(`turn/start=#${firstTurn}`)
      if (lastUser !== undefined) anchors.push(`最后用户消息=#${lastUser}`)
      if (lastTool !== undefined) anchors.push(`最后一个工具事件=#${lastTool}`)
      if (anchors.length > 0) lines.push(`> 定位用：\`context_snapshot.events[序号]\` → ${anchors.join('，')}`)
    }
    lines.push('> 要核对任何细节，直接 read 这个文件——里面有系统提示、全部用户/助手消息和工具调用记录。')
    lines.push('')
  } else if (scale.length > 0) {
    lines.push(`> 源会话规模：${scale.join(' / ')}`)
    lines.push('')
  }

  const pending = todos.filter((item) => item.status !== 'completed')
  const done = todos.filter((item) => item.status === 'completed')
  const inProgress = pending.find((item) => item.status === 'in_progress')
  const head = recent.length > 0 ? recent[recent.length - 1] : undefined
  const lastRequest = requests.length > 0 ? requests[requests.length - 1] : undefined

  // ── 一句话（摘要在最前面：新会话读第一屏就该知道在干嘛）──────────────
  const headline =
    digest !== undefined && typeof digest.headline === 'string' && digest.headline !== ''
      ? digest.headline
      : inProgress !== undefined
        ? clip(inProgress.content, 160)
        : lastRequest !== undefined
          ? clip(lastRequest.text, 160)
          : head !== undefined && head.ask !== ''
            ? clip(head.ask, 160)
            : '（源会话没有留下明确的当前任务，请看下面的关键事实并读归档）'
  // ── 最后一轮要求（原文 · 照做）─────────────────────────────────────
  // 置顶：这是新会话最高优先级的输入。摘要可能漏字/改写，原文不会；
  // 保留换行与编号，照着做即可。原来排它前面的「一句话主线」如果就是
  // 这句原话（本地摘要回退或模型照抄），再写一遍等于重复，直接跳过。
  if (rawRequest !== undefined) {
    if (isHandoffDocument(rawRequest.text)) {
      // 交接链套娃防护：上一份交接文档被当成「最后一轮原文」时，逐字搬运
      // 会让文档逐代膨胀。只留引用（归档事件锚点）+ 一句话摘要，全文可回溯。
      const seq = eventIndexOf(events ?? [], (row) => row?.type === 'user/message')
      const anchor = seq === undefined ? '（归档内最后一条 user/message）' : `context_snapshot.events[#${seq}]`
      lines.push(SECTION.lastRequestRef)
      lines.push('')
      lines.push('> 最后一轮用户消息本身是一份交接文档；为避免交接链逐代全量搬运，这里只留引用与摘要，全文见归档锚点。')
      lines.push('')
      lines.push(`- 摘要：${handoffSummary(rawRequest.text)}`)
      lines.push(`- 原文位置：${anchor}`)
      lines.push('')
    } else {
      lines.push(SECTION.lastRequest)
      lines.push('')
      lines.push(`> 第 ${rawRequest.turn} 轮用户原话，逐字保留（不摘要、不改写）。新会话照这条做。`)
      lines.push('')
      lines.push(rawRequest.text)
      lines.push('')
    }
  }
  // ── 上一轮结论（原文 · 完稿）───────────────────────────────────────
  // 交接点是 turn/end，那一轮的最终回复**已经落盘**。以前它没有独立小节，
  // 只在「已经做到哪」里被 clip 到 240 字（且本地摘要有 bullets 时连这行都不写），
  // 结果「15 轮时 agent 刚出完最终结论，新会话完全不知道结论是什么」。
  // 现在结论单独成节、逐字保留，并按预算上限裁剪。
  const finalAnswer = conclusion !== null && typeof conclusion === 'object' && typeof conclusion.text === 'string' && conclusion.text.trim() !== ''
    ? conclusion
    : events !== undefined
      ? lastAssistantConclusion(events)
      : undefined
  if (finalAnswer !== undefined) {
    const allowance = Math.max(600, Math.min(2400, Math.floor(max * 0.5)))
    lines.push(SECTION.conclusion)
    lines.push('')
    const where = Number(finalAnswer.turn) > 0 ? `第 ${finalAnswer.turn} 轮` : '源会话最后一轮'
    lines.push(`> ${where}的最终回复原文（${finalAnswer.text.length} 字，未摘要；超预算部分见归档）。新会话从这里接上，不要重做已经做完的事。`)
    lines.push('')
    lines.push(clip(finalAnswer.text, allowance))
    lines.push('')
  }

  const headlineDuplicatesRaw = rawRequest !== undefined && sameMainline(headline, rawRequest.text)
  if (!headlineDuplicatesRaw) {
    lines.push(SECTION.headline)
    lines.push('')
    lines.push(`**${clip(oneLine(headline), 200)}**`)
    if (digest !== undefined && digest.source === 'llm') lines.push('')
    if (digest !== undefined && digest.source === 'llm') lines.push('> 主线由模型压缩生成；所有路径/命令/错误以「关键事实」与归档为准。')
    lines.push('')
  }

  // ── 已经做到哪 ───────────────────────────────────────────────────────
  const didLines = []
  if (digest !== undefined && Array.isArray(digest.bullets) && digest.bullets.length > 0) {
    didLines.push(...digest.bullets)
  } else {
    if (done.length > 0) didLines.push(`已完成 ${done.length} 项：${clip(done.slice(-5).map((item) => item.content).join('；'), 400)}`)
    for (const line of summaryLines.slice(0, 5)) didLines.push(clip(line, 200))
    if (head !== undefined && head.did !== '') didLines.push(clip(head.did, 240))
  }
  lines.push(SECTION.state)
  lines.push('')
  if (didLines.length === 0) {
    lines.push('- （没有可提炼的结论：先读归档里的 assistant 消息，或直接看仓库 git status）')
  } else {
    for (const line of didLines.slice(0, 6)) lines.push(`- ${clip(line, 240)}`)
  }
  lines.push('')

  // ── 下一步 ───────────────────────────────────────────────────────────
  lines.push(SECTION.todo)
  lines.push('')
  const nextLines = []
  if (digest !== undefined && Array.isArray(digest.next) && digest.next.length > 0) nextLines.push(...digest.next)
  for (const item of pending.slice(0, todoLimit)) {
    const mark = item.status === 'in_progress' ? '进行中' : '待办'
    nextLines.push(`[${mark}] ${clip(item.content, 200)}`)
  }
  if (nextLines.length === 0) {
    // 置顶原文已经写了完整要求，这里只指回它，不再复述一遍。
    if (rawRequest !== undefined) nextLines.push('按文档开头的「最后一轮要求（原文 · 照做）」执行，动手前先确认仓库当前状态')
    else if (lastRequest !== undefined) nextLines.push(`按「${clip(lastRequest.text, 120)}」继续，动手前先确认仓库当前状态`)
    else nextLines.push('（源会话没有留下待办；先 git status + 读归档，再决定做什么）')
  }
  for (const line of nextLines.slice(0, todoLimit)) lines.push(`- ${clip(line, 240)}`)
  if (pending.length > todoLimit) lines.push(`- ……另有 ${pending.length - todoLimit} 项，见源会话 todo 面板`)
  lines.push('')

  // ── 关键事实（路径/命令/错误/约束/结论，一行一条）────────────────────
  const groups = factSections(facts, { perGroup: 6 })
  if (groups.length === 0) {
    // 没有任何可提取的事实也要留标题 + 一句可操作的话：
    // 空一节会让新会话以为「这活没碰过文件」，其实是提取不到。
    lines.push(SECTION.facts)
    lines.push('')
    lines.push('- （日志里没有可提取的路径/命令/错误；去归档里 read assistant 消息与工具调用）')
    lines.push('')
  } else {
    lines.push(SECTION.facts)
    lines.push('')
    for (const group of groups) {
      lines.push(`**${group.title}**`)
      for (const line of group.lines) lines.push(`- ${clip(line, 220)}`)
    }
    lines.push('')
    if (Array.isArray(facts.constraints) && facts.constraints.length > 0) {
      lines.push('> 上面的「约束」是源会话里用户明说过的红线，新会话照做，不要重新发明。')
      lines.push('')
    }
  }

  // ── 更早的用户要求（逐字，供参考）──────────────────────────────────
  // 最后一轮原文已经单独放在文档最前面；这里只列更早的 3 条，
  // 避免同一句要求既在头部原文、又在这里重复出现。
  const earlierRequests = requests.filter((item) => rawRequest === undefined || item.turn !== rawRequest.turn || item.text !== rawRequest.text)
  if (earlierRequests.length > 0) {
    lines.push(SECTION.requests)
    lines.push('')
    lines.push('> 更早的用户要求（已压成一行，仅供回溯；最后一轮要求见文档开头原文）。')
    lines.push('')
    for (const item of earlierRequests) {
      const shown = isHandoffDocument(item.text)
        ? `［交接文档·已摘要］${handoffSummary(item.text)}`
        : clip(item.text, 400)
      lines.push(`- 第 ${item.turn} 轮：${shown}`)
    }
    lines.push('')
  }

  // ── 最近几轮（一行一轮，最后才出现）──────────────────────────────────
  if (recent.length > 0) {
    lines.push(SECTION.recent)
    lines.push('')
    for (const slot of recent) {
      const ask = slot.ask === '' ? '（该轮没有用户消息）' : clip(slot.ask, 110)
      const did = slot.did === '' ? '' : ` → ${clip(slot.did, 130)}`
      lines.push(`- 第 ${slot.turn} 轮：${ask}${did}`)
    }
    lines.push('')
  }

  // ── 注意事项 ─────────────────────────────────────────────────────────
  lines.push(SECTION.avoid)
  lines.push('')
  if (digest !== undefined && Array.isArray(digest.guard)) {
    for (const line of digest.guard.slice(0, 3)) lines.push(`- ${clip(line, 180)}`)
  }
  if (trail !== undefined && trail.total > 0) {
    const shown = trail.items.map((item) => (item.hint === '' ? item.name : `${item.name}「${item.hint}」`)).join(' → ')
    lines.push(`- 源会话共 ${trail.total} 次工具调用，最近：${clip(shown, 400)}`)
  }
  lines.push(`- 工作目录：\`${clip(projectRoot, 260)}\``)
  lines.push('- 这是**自动生成的交接文档**，摘要和待办可能为空（取决于宿主是否装并启用了对应插件）；')
  lines.push('  需要原文时读上面的归档文件，那里是完整事件流，不是摘要。')
  lines.push('- 动手前先确认仓库当前状态（`git status` / 测试），不要假设本文件写完就没变化。')

  // ── 字数预算：先砍「最近几轮 / 更早要求」（都是可再生的摘要），
  // 「最后一轮原文」「上一轮结论」「关键事实」「下一步」保留 —— 正文不许无限长。
  let text = lines.join('\n')
  const dropSection = (from, to) => {
    const start = lines.indexOf(from)
    if (start < 0) return false
    const stop = lines.indexOf(to, start + 1)
    if (stop < 0) return false
    lines.splice(start, stop - start)
    text = lines.join('\n')
    return true
  }
  if (text.length > max) dropSection(SECTION.recent, SECTION.avoid)
  if (text.length > max) dropSection(SECTION.requests, SECTION.avoid)
  if (text.length > max) text = `${text.slice(0, max)}\n\n> （正文已按 ${max} 字预算截断，完整内容见上方归档文件）\n`

  return `${text.replace(/\n{3,}/g, '\n\n').trimEnd()}\n`
}
