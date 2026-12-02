import test from 'node:test'
import assert from 'node:assert/strict'
import { buildHandoff } from '../src/handoff.js'

const HANDOFF = [
  '# 交接文档：demo',
  '',
  '> 来自会话「测试」',
  '',
  '## 一句话',
  '',
  '**修好导出 bug**',
  '',
  '## 最后一轮要求（原文 · 照做）',
  '',
  '> 第 3 轮用户原话，逐字保留。',
  '',
  '把导出补上',
  '',
  '## 关键事实',
  '',
  '**文件**',
  '- src/x.js',
  '',
  '## 下一步',
  '',
  '- 跑 npm test',
].join('\n')

test('交接文档式用户消息只留引用+摘要，不整份搬运', () => {
  const events = [
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'user/message', data: { content: [{ type: 'text', text: HANDOFF }] } },
  ]
  const text = buildHandoff({
    projectRoot: 'D:\\proj',
    lastRequestRaw: { turn: 1, text: HANDOFF },
    currentEvents: events,
  })
  assert.ok(text.includes('## 最后一轮要求（引用 · 摘要）'), '应用引用节标题')
  assert.ok(!text.includes('## 最后一轮要求（原文 · 照做）'), '不该再输出逐字原文节标题')
  assert.ok(text.includes('摘要：修好导出 bug'), '摘要取一句话主线')
  assert.ok(text.includes('context_snapshot.events[#1]'), '引用指向归档锚点')
  assert.ok(!text.includes('**文件**\n- src/x.js'), '交接文档正文未被整份搬运')
})

test('普通用户要求仍逐字保留原文', () => {
  const text = buildHandoff({
    projectRoot: 'D:\\proj',
    lastRequestRaw: { turn: 9, text: '把 12 号模块的导出补上，别动 lib/' },
  })
  assert.ok(text.includes('## 最后一轮要求（原文 · 照做）'))
  assert.ok(text.includes('把 12 号模块的导出补上，别动 lib/'))
})

test('更早要求里的交接文档被摘要化，普通要求保留', () => {
  const text = buildHandoff({
    projectRoot: 'D:\\proj',
    lastRequestRaw: { turn: 9, text: '当前真实任务' },
    requests: [
      { turn: 1, text: HANDOFF },
      { turn: 2, text: '普通旧要求' },
    ],
  })
  assert.ok(text.includes('［交接文档·已摘要］修好导出 bug'), '旧交接文档被摘要')
  assert.ok(text.includes('第 2 轮：普通旧要求'), '普通要求保留')
  assert.ok(!text.includes('**文件**\n- src/x.js'), '旧交接文档正文未搬运')
})