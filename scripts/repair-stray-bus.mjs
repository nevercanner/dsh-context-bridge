#!/usr/bin/env node
/**
 * repair-stray-bus —— 修复 12-10 交接事故留下的坏数据。
 *
 * 事故形状：会话 cwd 漂进 .dsh-archive 后，交接把归档目录当项目根，
 * 在 <项目>/.dsh-archive/.dsh-bus/ 下写了一份 names.json（把交接出的新会话
 * 注册成一个以归档目录为「项目」的总线成员）。归档目录不是项目，这份登记
 * 是污染；留着会让总线名册出现一个不属于任何项目的条目。
 *
 * 用法：
 *   node scripts/repair-stray-bus.mjs                 # 干跑：只列出发现的污染
 *   node scripts/repair-stray-bus.mjs --apply        # 真正删除
 *   node scripts/repair-stray-bus.mjs --root D:\\other-project
 *
 * 只删「归档目录底下的 .dsh-bus」，不碰任何真实项目的 .dsh-bus。
 */
import { readdir, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'

const args = process.argv.slice(2)
const apply = args.includes('--apply')
const rootFlag = args.indexOf('--root')
const root = rootFlag !== -1 && args[rootFlag + 1] ? args[rootFlag + 1] : process.cwd()

const ARCHIVE_DIRS = ['.dsh-archive']

async function findStray(dir, depth, found) {
  if (depth > 3) return
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const full = join(dir, entry.name)
    if (ARCHIVE_DIRS.includes(entry.name)) {
      const bus = join(full, '.dsh-bus')
      try {
        const info = await stat(bus)
        if (info.isDirectory()) found.push({ bus, under: full })
      } catch {
        // 没有 .dsh-bus，跳过
      }
      // 归档目录内部也可能再嵌套（双层套娃事故），继续往下扫
      await findStray(full, depth + 1, found)
      continue
    }
    if (entry.name.startsWith('.')) continue // 不进其它隐藏目录
    await findStray(full, depth + 1, found)
  }
}

const found = []
await findStray(root, 0, found)

if (found.length === 0) {
  console.log(`未发现污染：${root} 下没有归档目录里的 .dsh-bus`)
  process.exit(0)
}

for (const item of found) {
  console.log(`发现污染：${item.bus}（挂在归档目录 ${item.under} 下）`)
}

if (!apply) {
  console.log(`\n共 ${found.length} 处。dry-run：未删除任何文件；加 --apply 真正删除。`)
  process.exit(0)
}

for (const item of found) {
  await rm(item.bus, { recursive: true, force: true })
  console.log(`已删除：${item.bus}`)
}
console.log(`\n完成：清理 ${found.length} 处污染。`)
