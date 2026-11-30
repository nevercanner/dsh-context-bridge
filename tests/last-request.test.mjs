import test from 'node:test'
import assert from 'node:assert/strict'
import { buildHandoff, lastUserRequest } from '../src/handoff.js'
import { localDigest, promptMaterial } from '../src/digest.js'

const withLastTurn = (text) => [
  { type: 'turn/start', data: { turn: 1 } },
  { type: 'user/message', data: { content: [{ type: 'text', text: '第一件事' }] } },
  { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  { type: 'turn/start', data: { turn: 2 } },
  { type: 'user/message', data: { content: [{ type: 'text', text }] } },
  { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } },
]

test('lastUserRequest 取最后一条用户消息原文并保留换行', () => {
  const text = '第 2 轮要求：\n1. 别动 lib/\n2. 跑 npm test'
  const got = lastUserRequest(withLastTurn(text))
  assert.equal(got.turn, 2)
  assert.equal(got.text, text)
})

test('lastUserRequest 剥掉 harness 注入的 system-reminder / 运行时快照', () => {
  const text = [
    '真正的要求：补上导出',
    '<system-reminder>这些规则不能丢</system-reminder>',
    'Current runtime context. This snapshot supersedes earlier runtime-context snapshots.',
    'Time sampled while preparing turn 1, step 1: 2026-11-30T22:00:00+08:00',
    '',
    'Body of the current real request follows.',
  ].join('\n')
  const got = lastUserRequest(withLastTurn(text))
  assert.equal(got.text, '真正的要求：补上导出\n\nBody of the current real request follows.')
  assert.ok(!got.text.includes('system-reminder'))
  assert.ok(!got.text.includes('Time sampled'))
})

test('lastUserRequest 剥掉样板后为空时回退到上一条真实用户消息', () => {
  // 最后一轮可能只有注入样板（没有真人文字）；此时应回退到上一条真实要求，
  // 而不是把空字符串贴进文档最显眼处。
  const text = '<system-reminder>只有系统提醒</system-reminder>\nTime sampled while preparing turn 1, step 1: 2026-11-30T22:00:00+08:00'
  const got = lastUserRequest(withLastTurn(text))
  assert.equal(got.turn, 1)
  assert.equal(got.text, '第一件事')
})

test('lastUserRequest 在完全没有真实用户消息时返回 undefined', () => {
  const events = [
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'user/message', data: { content: [{ type: 'text', text: '<system-reminder>只有系统提醒</system-reminder>' }] } },
  ]
  assert.equal(lastUserRequest(events), undefined)
})

test('buildHandoff 一句话与置顶原文是同一句时不再重复', () => {
  const text = '我希望你能抱着写毕业论文的态度去写研报，至少要有引用吧'
  const output = buildHandoff({
    projectRoot: 'D:\\proj',
    title: '# 交接文档：研报变现路径研究',
    requests: [{ turn: 15, text }],
    currentEvents: withLastTurn(text),
  })
  assert.ok(output.includes('## 最后一轮要求（原文 · 照做）'))
  assert.ok(!output.includes('## 一句话'))
  assert.ok(output.indexOf('## 最后一轮要求') < output.indexOf('## 已经做到哪'))
})

test('buildHandoff 把最后一轮原文放在最显眼处，更早要求降级', () => {
  const events = withLastTurn('现在把最后一轮的原文照做')
  const text = buildHandoff({
    projectRoot: 'D:\\proj',
    requests: [
      { turn: 1, text: '第一件事' },
      { turn: 2, text: '现在把最后一轮的原文照做' },
    ],
    currentEvents: events,
  })
  assert.ok(text.includes('## 最后一轮要求（原文 · 照做）'))
  assert.ok(text.includes('现在把最后一轮的原文照做'))
  // 原文与「一句话」同源时不再重复输出「一句话」节
  assert.ok(!text.includes('## 一句话'))
  assert.ok(text.indexOf('## 最后一轮要求') < text.indexOf('## 已经做到哪'))
  assert.ok(text.includes('## 更早的用户要求（供参考）'))
  // 同一轮不重复出现在「更早」里
  const earlier = text.slice(text.indexOf('## 更早的用户要求'))
  assert.ok(!earlier.includes('第 2 轮：'))
})

test('localDigest 下一步在原文存在时指向置顶节，不复述原话', () => {
  const text = '我希望你能抱着写毕业论文的态度去写研报，至少要有引用吧'
  const digest = localDigest({
    title: '研报变现路径研究',
    requests: [{ turn: 15, text }],
    lastRequestRaw: { turn: 15, text },
  })
  assert.ok(!digest.next.some((line) => line.includes(text)))
  assert.ok(digest.next.some((line) => line.includes('最后一轮要求')))
})

test('buildHandoff 预算不足时先砍「最近几轮 / 更早要求」，保留原文', () => {
  const text = buildHandoff({
    projectRoot: 'D:\\proj',
    lastRequestRaw: { turn: 9, text: '原文不能丢：别动 lib/' },
    requests: [
      { turn: 1, text: '很早以前的一长串说明' },
      { turn: 8, text: '上一轮的补充说明' },
    ],
    recent: [{ turn: 1, ask: '旧问题', did: '旧结论' }],
    budget: 450,
  })
  assert.ok(text.includes('原文不能丢：别动 lib/'))
  assert.ok(!text.includes('## 更早的用户要求'))
  assert.ok(!text.includes('## 最近几轮'))
})

test('promptMaterial 把最后一轮原文以最高优先级送进模型摘要', () => {
  const material = promptMaterial({
    title: '会话',
    lastRequestRaw: { turn: 9, text: '别动 lib/\n只改 src/x.js' },
    requests: [{ turn: 8, text: '更早的要求' }],
  })
  assert.ok(material.includes('【最后一轮用户要求·原文·最高优先级】'))
  assert.ok(material.includes('别动 lib/\n只改 src/x.js'))
  assert.ok(material.indexOf('【最后一轮') < material.indexOf('更早'))
})
