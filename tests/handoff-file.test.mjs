import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir, homedir } from 'node:os'
import {
  DEFAULT_HANDOFF_DIR,
  DEFAULT_HANDOFF_FILE_NAME,
  HANDOFF_DIR_ENV,
  HANDOFF_FILE_NAME_ENV,
  describeHandoffStorage,
  fillHandoffFileName,
  formatStamp,
  handoffDirFor,
  handoffFileNameTemplate,
  ledgerPathFor,
  latestHandoffRecord,
  readHandoffRecords,
  recordHandoffFile,
  sessionId8Of,
  writeHandoffFile,
} from '../src/handoff-file.js'
import {
  HANDOFF_PROMPT_INSTRUCTION,
  HANDOFF_PROMPT_SECTIONS,
  composeHandoffPrompt,
  generateHandoffPromptFile,
  parsePromptSections,
} from '../src/handoff-prompt.js'

const temps = []

async function tmp(prefix = 'bridge-handoff-') {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  temps.push(dir)
  return dir
}

after(async () => {
  for (const dir of temps) await rm(dir, { recursive: true, force: true })
})

/** 只实现 llm + logger；stream 一次性交出 reply。reply=undefined 模拟空输出。 */
function fakeCtx(reply) {
  const logs = { info: [], warn: [] }
  const ctx = {
    logger: {
      info: (line) => logs.info.push(String(line)),
      warn: (line) => logs.warn.push(String(line)),
      debug: () => {},
    },
    llm: {
      prepareCall: async (config) => ({
        config,
        stream: () => {
          if (reply === undefined) return (async function* () {})()
          return (async function* () {
            yield { type: 'text-delta', text: reply }
          })()
        },
      }),
    },
  }
  return { ctx, logs }
}

const MODEL_REPLY = [
  '# 交接提示词',
  '## 最后一轮要求',
  '把登录改成 JWT，别动注册流程',
  '## 已达成结论',
  '- auth 中间件改用 JWT',
  '- 本地测试 61 pass',
  '## 未完成 / 约束',
  '- 补 token 过期测试',
  '- 不许改注册流程',
  '## 下一步起始提示词',
  '接着把登录切换成 JWT：先补 token 过期测试，再跑 npm test，确认 61 pass 不掉。',
].join('\n')

const FACTS = {
  title: '登录重构',
  lastRequestRaw: { turn: 3, text: '把登录改成 JWT，别动注册流程' },
  todos: [{ content: '补 token 过期测试', status: 'in_progress' }],
  recent: [{ turn: 3, ask: '换 JWT', did: 'auth 中间件已切 JWT，测试 61 pass' }],
  facts: { files: [{ value: 'src/auth.mjs', count: 3, turn: 3, extra: '' }] },
}

const DIGEST = {
  headline: '登录换成 JWT',
  bullets: ['auth 中间件改用 JWT', '测试 61 pass'],
  next: ['补 token 过期测试'],
  guard: ['不要动注册流程'],
}

function generateInput(dir, extra = {}) {
  return {
    facts: FACTS,
    digest: DIGEST,
    route: { provider: 'deepseek', model: 'deepseek-chat' },
    config: { handoffDir: dir },
    projectRoot: dir,
    sourceSessionId: 'session-abcd1234-5678',
    newSessionId: 'session-newffff',
    archivePath: join(dir, 'archive.json'),
    now: new Date(2025, 0, 7, 15, 30, 12),
    ...extra,
  }
}

test('formatStamp 输出本地 20250107-153012 形状', () => {
  assert.equal(formatStamp(new Date(2025, 0, 7, 15, 30, 12)), '20250107-153012')
  assert.equal(formatStamp(new Date(2025, 10, 9, 1, 2, 3)), '20251109-010203')
  assert.equal(formatStamp('not-a-date'), formatStamp(new Date()))
})

test('sessionId8Of 剥掉 session- 前缀，避免所有文件同名', () => {
  assert.equal(sessionId8Of('session-abcd1234-5678'), 'abcd1234')
  assert.equal(sessionId8Of('plain-id-xyz'), 'plain-id')
  assert.equal(sessionId8Of('session-'), 'session-')
  assert.equal(sessionId8Of(''), 'nosession')
})

test('默认命名：handoff-{stamp}-{sessionId8}.md，无扩展名时补 .md', () => {
  const name = fillHandoffFileName(DEFAULT_HANDOFF_FILE_NAME, {
    sessionId: 'session-abcd1234-5678',
    now: new Date(2025, 0, 7, 15, 30, 12),
  })
  assert.equal(name, 'handoff-20250107-153012-abcd1234.md')
  const custom = fillHandoffFileName('交接-{sessionId8}-{stamp}', {
    sessionId: 'session-abcd1234',
    stamp: '20250107-153012',
  })
  assert.equal(custom, '交接-abcd1234-20250107-153012.md')
})

test('目录优先级：配置 > 环境变量 > 常量默认，相对路径按项目根解析', async () => {
  const root = await tmp('bridge-dir-')
  const home = join(root, 'home')
  const fromConfig = join(root, 'from-config')
  const fromEnv = join(root, 'from-env')
  assert.equal(
    handoffDirFor({ config: { handoffDir: fromConfig }, projectRoot: root, env: { [HANDOFF_DIR_ENV]: fromEnv }, home }),
    fromConfig,
  )
  assert.equal(
    handoffDirFor({ config: { handoffDir: '' }, projectRoot: root, env: { [HANDOFF_DIR_ENV]: fromEnv }, home }),
    fromEnv,
  )
  assert.equal(
    handoffDirFor({ config: {}, projectRoot: root, env: {}, home }),
    join(home, '.dsh', 'dsh-context-bridge', 'handoffs'),
  )
  assert.equal(handoffDirFor({ config: { handoffDir: '' }, env: {}, home: homedir() }), DEFAULT_HANDOFF_DIR)
  assert.equal(
    handoffDirFor({ config: { handoffDir: 'handoffs' }, projectRoot: root, env: {}, home }),
    join(root, 'handoffs'),
  )
  assert.equal(handoffDirFor({ config: { handoffDir: '~/x' }, env: {}, home }), join(home, 'x'))
})

test('命名模板缺占位符或带路径分隔符时退回默认并给出原因', () => {
  const ok = handoffFileNameTemplate({ config: { handoffFileName: '交接-{stamp}-{sessionId8}.md' } })
  assert.equal(ok.template, '交接-{stamp}-{sessionId8}.md')
  assert.equal(ok.fallback, false)

  const missing = handoffFileNameTemplate({ config: { handoffFileName: 'just-{stamp}.md' } })
  assert.equal(missing.template, DEFAULT_HANDOFF_FILE_NAME)
  assert.equal(missing.fallback, true)
  assert.ok(missing.reason.includes('{sessionId8}'), missing.reason)

  const pathish = handoffFileNameTemplate({ config: { handoffFileName: '../{stamp}-{sessionId8}.md' } })
  assert.equal(pathish.fallback, true)
  assert.ok(pathish.reason.includes('路径分隔符'), pathish.reason)

  const fromEnv = handoffFileNameTemplate({ env: { [HANDOFF_FILE_NAME_ENV]: 'env-{stamp}-{sessionId8}.md' } })
  assert.equal(fromEnv.template, 'env-{stamp}-{sessionId8}.md')

  const fallbackDefault = handoffFileNameTemplate({})
  assert.equal(fallbackDefault.template, DEFAULT_HANDOFF_FILE_NAME)
})

test('describeHandoffStorage 暴露每一层的来源，不建目录', async () => {
  const root = await tmp('bridge-desc-')
  const summary = describeHandoffStorage({
    config: { handoffDir: join(root, 'cfg'), handoffFileName: 'x-{stamp}-{sessionId8}.md' },
    projectRoot: root,
    env: {},
    home: root,
  })
  assert.equal(summary.dir, join(root, 'cfg'))
  assert.equal(summary.dirSource, 'config')
  assert.equal(summary.templateSource, 'config')
  assert.equal(existsSync(join(root, 'cfg')), false)
})

test('writeHandoffFile：目录不存在自动建、原子写、同秒再写不覆盖', async () => {
  const root = await tmp('bridge-write-')
  const dir = join(root, 'nested', 'handoffs')
  const first = await writeHandoffFile({ dir, fileName: 'handoff-x.md', body: 'first body\n' })
  assert.equal(first.createdDir, true)
  assert.equal(first.file, join(dir, 'handoff-x.md'))
  assert.equal(await readFile(first.file, 'utf8'), 'first body\n')

  const second = await writeHandoffFile({ dir, fileName: 'handoff-x.md', body: 'second body\n' })
  assert.equal(second.file, join(dir, 'handoff-x-2.md'))
  assert.equal(await readFile(first.file, 'utf8'), 'first body\n')
  assert.equal(await readFile(second.file, 'utf8'), 'second body\n')

  const files = await readdir(dir)
  assert.deepEqual(files.sort(), ['handoff-x-2.md', 'handoff-x.md'])
  assert.equal(files.some((name) => name.endsWith('.tmp')), false, '不能留下半截 tmp 文件')
  assert.equal(files.some((name) => name.endsWith('.jsonl')), false, 'writeHandoffFile 不写台账')
})

test('writeHandoffFile 拒绝空目录与空正文', async () => {
  const root = await tmp('bridge-write-bad-')
  await assert.rejects(() => writeHandoffFile({ dir: '', body: 'x' }), /目录未配置/)
  await assert.rejects(() => writeHandoffFile({ dir: join(root, 'handoffs'), body: '' }), /正文为空/)
})

test('parsePromptSections 认得换过标题的四节，认不出标题时整段留作 raw', () => {
  const parsed = parsePromptSections(
    '# 交接提示词\n## 最后一轮要求\n原话\n## 结论\n- 完成 A\n### 子标题\n细节\n## 限制 / 未完成\n- 别动 B\n## 起始提示词\n接着做 C',
  )
  assert.equal(parsed.matched, 4)
  assert.equal(parsed.lastRequest, '原话')
  assert.ok(parsed.done.includes('完成 A'))
  assert.ok(parsed.done.includes('子标题'), '未知的更低级标题要留在正文里')
  assert.ok(parsed.todo.includes('别动 B'))
  assert.equal(parsed.next, '接着做 C')

  const raw = parsePromptSections('没有任何标题的一段模型输出：登录已改成 JWT。')
  assert.equal(raw.matched, 0)
  assert.equal(raw.raw, '没有任何标题的一段模型输出：登录已改成 JWT。')
  assert.equal(parsePromptSections('   ').matched, 0)
})

test('composeHandoffPrompt：四节齐全、最后一轮原文逐字、结论与下一步非空', () => {
  const text = composeHandoffPrompt({
    facts: FACTS,
    digest: DIGEST,
    model: parsePromptSections(MODEL_REPLY),
    sourceSessionId: 'session-abcd1234',
    newSessionId: 'session-new',
    archivePath: 'D:/tmp/archive.json',
    now: new Date(2025, 0, 7, 15, 30, 12),
  })
  for (const title of Object.values(HANDOFF_PROMPT_SECTIONS)) assert.ok(text.includes(title), `缺小节 ${title}`)
  assert.ok(text.includes('把登录改成 JWT，别动注册流程'), '最后一轮原文必须逐字出现')
  const doneIndex = text.indexOf(HANDOFF_PROMPT_SECTIONS.done)
  const todoIndex = text.indexOf(HANDOFF_PROMPT_SECTIONS.todo)
  const doneBlock = text.slice(doneIndex, todoIndex)
  assert.ok(doneBlock.includes('auth 中间件改用 JWT'), doneBlock)
  const nextIndex = text.indexOf(HANDOFF_PROMPT_SECTIONS.next)
  assert.ok(text.slice(nextIndex).includes('补 token 过期测试'), '下一步要能用')
  assert.ok(text.includes('D:/tmp/archive.json'))
})

test('composeHandoffPrompt：模型缺 结论/下一步 时用摘要兜底，不出现空小节', () => {
  const text = composeHandoffPrompt({
    facts: FACTS,
    digest: DIGEST,
    model: parsePromptSections('## 最后一轮要求\n随便写的\n## 未完成 / 约束\n- 别动注册流程'),
    now: new Date(2025, 0, 7, 15, 30, 12),
  })
  const doneIndex = text.indexOf(HANDOFF_PROMPT_SECTIONS.done)
  const todoIndex = text.indexOf(HANDOFF_PROMPT_SECTIONS.todo)
  const nextIndex = text.indexOf(HANDOFF_PROMPT_SECTIONS.next)
  assert.ok(text.slice(doneIndex, todoIndex).includes('测试 61 pass'), '结论要回落到摘要')
  assert.ok(text.slice(nextIndex).includes('补 token 过期测试'), '下一步要回落到摘要')
})

test('composeHandoffPrompt：模型整段没有小节也不丢，全部放进结论', () => {
  const text = composeHandoffPrompt({
    facts: FACTS,
    digest: DIGEST,
    model: parsePromptSections('一句话：登录已改 JWT，测试全绿。'),
  })
  const doneIndex = text.indexOf(HANDOFF_PROMPT_SECTIONS.done)
  const todoIndex = text.indexOf(HANDOFF_PROMPT_SECTIONS.todo)
  assert.ok(text.slice(doneIndex, todoIndex).includes('登录已改 JWT，测试全绿'), '模型原文不能丢')
})

test('composeHandoffPrompt：模型失败时用 facts.conclusion 原文，不回落关键词碎片', () => {
  // 回归：真实事故里模型调用失败，本地摘要只剩「改动集中在 X」「expiry」「turn」
  // 这类碎片，新会话照着碎片干活直接跑偏。结论原文必须在碎片之前。
  const conclusion = 'resultSeq 记首次 seq，折叠重写另记 rewriteSeq。已落盘 scripts/real-session-baseline.mjs、tests/real-session-baseline.test.mjs。'
  const text = composeHandoffPrompt({
    facts: { ...FACTS, conclusion },
    digest: { headline: 'x', bullets: ['改动集中在 src/index.ts', 'expiry', 'turn'], next: ['补测试'], guard: [] },
    model: { matched: 0, raw: '' },
    now: new Date(2025, 0, 7, 15, 30, 12),
  })
  const doneIndex = text.indexOf(HANDOFF_PROMPT_SECTIONS.done)
  const todoIndex = text.indexOf(HANDOFF_PROMPT_SECTIONS.todo)
  const doneBlock = text.slice(doneIndex, todoIndex)
  assert.ok(doneBlock.includes('resultSeq 记首次 seq'), '结论原文必须出现在已达成结论')
  assert.ok(doneBlock.includes('real-session-baseline.mjs'), '结论里的落盘事实必须保留')
  assert.ok(!doneBlock.includes('改动集中在 src/index.ts'), '关键词碎片不得抢占结论原文')
})

test('generateHandoffPromptFile：本地回落时结论原文优先于摘要碎片', async () => {
  const root = await tmp('bridge-gen-conclusion-')
  const conclusion = '已确认：real-session-baseline 落盘，expiry 主逻辑 pendingExpiryTurns 已加。'
  const out = await generateHandoffPromptFile(
    { logger: { warn() {}, info() {} } },
    generateInput(root, {
      route: undefined,
      facts: {
        ...FACTS,
        conclusion,
      },
      digest: { headline: 'h', bullets: ['改动集中在 src/index.ts', 'expiry'], next: ['补测试'], guard: [] },
    }),
  )
  assert.equal(out.ok, true)
  assert.equal(out.source, 'local')
  const body = await readFile(out.file, 'utf8')
  assert.ok(body.includes('real-session-baseline 落盘'), '结论原文必须落盘')
  assert.ok(!body.includes('改动集中在 src/index.ts'), '碎片不得出现在结论节')
})

test('HANDOFF_PROMPT_INSTRUCTION：含顺序约束、单一步骤、结论证据要求、建议/事实分离、前置校验', () => {
  assert.ok(HANDOFF_PROMPT_INSTRUCTION.includes('先做 A，再做 B'), '必须写顺序约束，防跳步跑偏')
  assert.ok(HANDOFF_PROMPT_INSTRUCTION.includes('只给一个明确动作'), '下一步必须单一明确')
  assert.ok(HANDOFF_PROMPT_INSTRUCTION.includes('已经确认的事实'), '结论必须基于证据')
  assert.ok(HANDOFF_PROMPT_INSTRUCTION.includes('不要跳过 A 直接做 B'), '顺序约束要显式')
  assert.ok(HANDOFF_PROMPT_INSTRUCTION.includes('建议 / 待定'), '建议与事实必须显式分开')
  assert.ok(HANDOFF_PROMPT_INSTRUCTION.includes('前置校验'), '下一步必须前置校验')
  assert.ok(HANDOFF_PROMPT_INSTRUCTION.includes('上一轮声称已落盘的产物'), '前置校验要核对落盘状态')
})

test('composeHandoffPrompt 本地回落：待办编号成步骤、下一步以前置校验开头', () => {
  const text = composeHandoffPrompt({
    facts: { ...FACTS, conclusion: '已确认：baseline 落盘。' },
    digest: DIGEST,
    model: { matched: 0, raw: '' },
    now: new Date(2025, 0, 7, 15, 30, 12),
  })
  const todoIndex = text.indexOf(HANDOFF_PROMPT_SECTIONS.todo)
  const nextIndex = text.indexOf(HANDOFF_PROMPT_SECTIONS.next)
  const todoBlock = text.slice(todoIndex, nextIndex)
  assert.ok(todoBlock.includes('待办（按顺序做，不要跳步'), '待办要标顺序')
  assert.ok(todoBlock.includes('1. 补 token 过期测试'), '待办编号成步骤')
  const nextBlock = text.slice(nextIndex)
  assert.ok(nextBlock.includes('前置校验（动手前必做）'), '下一步以前置校验开头')
  assert.ok(nextBlock.includes('核对上一轮声称已落盘的产物'), '前置校验要核对落盘状态')
  assert.ok(nextBlock.indexOf('前置校验') < nextBlock.indexOf('接下来按顺序做'), '校验在前、动作在后')
})

test('composeHandoffPrompt 结论原文节带事实/建议混排标注', () => {
  const text = composeHandoffPrompt({
    facts: { ...FACTS, conclusion: '已确认：测试全绿。建议：可以把 chain 收窄。' },
    digest: { headline: 'h', bullets: [], next: [], guard: [] },
    model: { matched: 0, raw: '' },
    now: new Date(2025, 0, 7, 15, 30, 12),
  })
  const doneIndex = text.indexOf(HANDOFF_PROMPT_SECTIONS.done)
  const todoIndex = text.indexOf(HANDOFF_PROMPT_SECTIONS.todo)
  const doneBlock = text.slice(doneIndex, todoIndex)
  assert.ok(doneBlock.includes('事实与建议可能混排'), '必须显式标注混排')
  assert.ok(doneBlock.includes('建议：可以把 chain 收窄'), '建议原文保留但带标注')
})

test('generateHandoffPromptFile：模型生成 → 落盘 → 台账 → info 日志', async () => {
  const root = await tmp('bridge-gen-')
  const { ctx, logs } = fakeCtx(MODEL_REPLY)
  const out = await generateHandoffPromptFile(ctx, generateInput(root))

  assert.equal(out.ok, true)
  assert.equal(out.source, 'llm')
  assert.equal(out.fileName, 'handoff-20250107-153012-abcd1234.md')
  assert.equal(out.file, join(root, 'handoff-20250107-153012-abcd1234.md'))
  assert.ok(existsSync(out.file), '文件必须真的落盘')

  const body = await readFile(out.file, 'utf8')
  assert.ok(body.includes(HANDOFF_PROMPT_SECTIONS.lastRequest))
  assert.ok(body.includes('把登录改成 JWT，别动注册流程'))
  assert.ok(body.includes(HANDOFF_PROMPT_SECTIONS.done))
  assert.ok(body.includes(HANDOFF_PROMPT_SECTIONS.next))
  assert.ok(!body.includes('sk-'), '不应写进密钥样式的串')

  const records = await readHandoffRecords(root)
  assert.equal(records.length, 1)
  assert.equal(records[0].file, out.file, '台账里的路径必须与落盘路径一致')
  assert.equal(records[0].source_session_id, 'session-abcd1234-5678')
  assert.ok(logs.info.some((line) => line.includes(out.file)), `info 日志要含完整路径：${logs.info.join('|')}`)
  assert.equal(out.ledger, ledgerPathFor(root))
})

test('generateHandoffPromptFile：没有模型服务时回落本地拼装，仍然有文件', async () => {
  const root = await tmp('bridge-gen-local-')
  const out = await generateHandoffPromptFile({ logger: { warn() {}, info() {} } }, generateInput(root, { route: undefined }))
  assert.equal(out.ok, true)
  assert.equal(out.source, 'local')
  const body = await readFile(out.file, 'utf8')
  assert.ok(body.includes('测试 61 pass'), '结论取自本地摘要')
  assert.ok(body.includes('补 token 过期测试'), '下一步取自本地摘要')
})

test('generateHandoffPromptFile：目录不可写时只 warn，不抛错', async () => {
  const root = await tmp('bridge-gen-unwritable-')
  const blocker = join(root, 'blocker')
  await writeFile(blocker, 'not a dir')
  const { ctx, logs } = fakeCtx(MODEL_REPLY)
  const out = await generateHandoffPromptFile(ctx, generateInput(join(blocker, 'nested')))
  assert.equal(out.ok, false)
  assert.equal(out.reason, 'write')
  assert.ok(logs.warn.some((line) => line.includes('写盘失败')), `要留下 warn：${logs.warn.join('|')}`)
})

test('连续两次交接：两个不同文件名，旧文件内容不被覆盖', async () => {
  const root = await tmp('bridge-gen-twice-')
  const { ctx } = fakeCtx(MODEL_REPLY)
  const input = generateInput(root)
  const first = await generateHandoffPromptFile(ctx, input)
  const second = await generateHandoffPromptFile(ctx, input)
  assert.equal(first.ok, true)
  assert.equal(second.ok, true)
  assert.notEqual(first.file, second.file)
  assert.ok(second.fileName.includes('-2'), second.fileName)
  assert.ok((await readFile(first.file, 'utf8')).includes('把登录改成 JWT'), '旧文件必须原样保留')
  const records = await readHandoffRecords(root)
  assert.equal(records.length, 2)
  assert.equal(records[1].file, second.file)
})

test('readHandoffRecords 跳过坏行，latestHandoffRecord 取最后一条', async () => {
  const root = await tmp('bridge-ledger-')
  await recordHandoffFile({ dir: root, entry: { file: 'a.md' } })
  await writeFile(ledgerPathFor(root), '{broken\n', { flag: 'a' })
  await recordHandoffFile({ dir: root, entry: { file: 'b.md' } })
  const records = await readHandoffRecords(root, 10)
  assert.deepEqual(records.map((item) => item.file), ['a.md', 'b.md'])
  assert.equal((await latestHandoffRecord(root)).file, 'b.md')
  assert.deepEqual(await readHandoffRecords(join(root, 'missing'), 3), [])
})
