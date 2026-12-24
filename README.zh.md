[English](./README.md) · **简体中文**

# dsh-context-bridge

DSH 会话**自动交接**。会话跑到 **30 轮**（`handoffRounds`，可改）时，插件在那一轮的 `turn/end` 上强制交接一次：把旧会话的**完整上下文**（系统提示、user/assistant 历史、tool/result）序列化归档成一份 JSON，把「当前目标 / 已做到哪 / 下一步 / 项目事实」压成一份交接文档投给新会话，用**侧边栏里的会话名**把新会话注册到会话总线，把原生 `dsh-schedule` 里仍指向旧会话的活跃定时任务一并改绑到新会话，最后把旧会话从活跃列表里归档。手动触发（菜单 / 面板按钮）仍然保留。

**为什么按轮次而不是按 token**：token 用量随工具输出剧烈抖动，同一个阈值在两个会话上意味着完全不同的工作量；轮次是宿主自己维护的序号（`turn/start` 的 `turn`），语义稳定、可复现、不需要插件维护任何计数器状态。

**阈值热改**：每次判断前都重读 `<项目>/.dsh-bridge.json`，插件里没有任何配置缓存 —— 会话中途把 `handoffRounds` 从 30 改成 40，下一轮就按 40 走，不用重启。

默认**开启**：没有配置文件也能用（30 轮 + `.dsh-archive` 归档）。要关掉某个项目的自动交接，写 `{"autoHandoff": false}`；要关掉整个插件，写 `{"enabled": false}`。

---

## 菜单里改交接轮数

会话行「…」菜单和交接面板都提供轮数选择：**15 / 20 / 25 / 30 / 40 / 50**。点一下即写入本项目的 `.dsh-bridge.json`（只改 `handoffRounds`，用户手写的其它字段原样保留），下一轮 `turn/end` 就按新阈值判断，不用重启。想用其它轮数（1–500）直接改配置文件。

## 什么时候触发

| 路径 | 触发点 | 说明 |
|---|---|---|
| 自动 | `session/event` 的 `turn/end`，且当前轮次 ≥ `handoffRounds` | 只在**一轮收尾**后动手，不在 turn 中途打断（否则用户刚发的这一轮永远得不到回答）。轮次默认按宿主的 `turn/end` 数（`roundsMode: "turn"`，含评审重试、中断重发这些轮）；想按「人真正说话的轮」算就设 `roundsMode: "user"`。日志里会出现 `handoff triggered at round 30` |
| 手动 | 会话行 `…` 菜单的 **上下文交接：生成并续接** / 面板里的 **立即交接** | 人的判断永远优先：想提前换会话就点 |
| 改轮次 | 会话行 `…` 菜单的 **自动交接轮次：30 轮 ▸**（15/20/25/30/其他）或面板里的下拉框 | 点选即写 `<项目>/.dsh-bridge.json` 的 `handoffRounds`，下一轮生效，不用重启 |

同一会话的**同一轮只尝试一次**。归档失败时交接整体中止（不建会话、不登记总线、原会话继续跑），并且不会在后续每一轮重撞同一个磁盘错误。

## 交接做了七件事

1. **归档旧上下文**（最先做，失败即整体中止）：`<项目>/.dsh-archive/<session_id>-<时间戳>.json`，字段 `session_id` / `archive_time` / `context_snapshot`（含系统提示、user/assistant 历史、tool/result 的全部原始事件）。tmp + rename 原子写，不留半个 JSON。
2. **建新会话**：`agents.create({ sessionId, agentOptions, meta: { cwd, parentSession } })`，**不带 seed**（seed 里的 `user/message` 会占住 surface 首家，把日志写成读不回来的形状）。
3. **把名字写进新会话自己**：`sessionTitle.rename(新会话, 源会话的侧边栏名)`，append 一条 `source.kind === 'user'` 的 `session/title` —— 侧边栏那一行立刻就是原会话的名字，下一代交接也继承得到。**必须在 `attach` 与 `followup` 之前**：宿主只在「会话还没有任何标题」时才生成 fallback 标题，晚一步侧栏就会被交接文档的抬头占位（v0.11.2 修，见下节）。
4. **登记会话总线**：注册名与侧边栏同一个名字，先把旧会话的同名登记摘掉（名称转移，避免同名双 owner）；没有可继承的名字才回退成新会话 id（UUID）。
5. **投递交接文档**：走 `agent.followup()`，让它真的开始干活，而不是挂着一份文档不动。
6. **定时任务跟着换会话**：把原生 `dsh-schedule` 中仍直接投递给旧会话的活跃任务改绑到新会话，**在旧会话归档之前**完成。宿主没有 schedule 服务时安静跳过。详见下节。
7. **藏起旧会话**：`workspaceRegistry.archiveSession()`。若旧会话还有**进行中的轮**（`turn/start` 未收尾），不掐断——先只写归档，等这一轮收尾后的下一次 `turn/end` 再补做移出（自动交接路径会在后续轮重试同一步，已交接的会话不会被二次交接）。没有进行中的轮时，活动报错才退 `{ stopActivity: true }`。旧会话不再出现在活跃列表，但仍可从归档文件恢复。

这几步的失败处理都在 `src/handoff-host.js` 的 `runHandoff` 里写成了显式分支，顺序不可调换。

## 产出长什么样

一份 Markdown，刻意写短 —— 把整段对话复述一遍的交接文档，自己又会撞上同一堵墙。**只在归档路径那一行之外不引用原文**，细节靠归档文件兜底。

| 小节 | 内容 | 源数据 |
|---|---|---|
| 抬头 | 默认就是**原会话的名字**（侧边栏手动名优先，其次会话标题）；没有名字就不输出抬头。想改/去掉见 `docTitle` |
| 头部 | 源会话标题/id、总线名、**旧上下文归档文件路径**、规模（几轮 / 几条事件）、**事件定位锚点**（`events[#68]` 这种，直接照着去归档里看） | 归档结果 |
| **最后一轮要求（原文 · 照做）** | 置顶、逐字保留**换行与措辞**（上限 1800 字），自动剥掉 harness 注入的 system-reminder / 运行时快照；新会话照这条做，不摘要、不改写 | 最后一条 `user/message` |
| **上一轮结论（原文 · 完稿）** | 第 N 轮（触发交接那一轮）助手的**最终回复原文**，不摘要、不改写（预算 = 文档预算的 50%，最多 2400 字）；排在置顶要求之后，新会话从这里接上，不必重做已完成的事 | 最后一条 `assistant/message`（剥掉 reasoning） |
| **最后一轮要求（引用 · 摘要）** | 当最后一轮用户消息**本身是一份交接文档**时（交接链滚动的典型形态），只留「一句话摘要 + 归档事件锚点引用」，不再逐字搬运整份交接文档——防止交接链逐代全量膨胀（套娃）；全文仍在归档里可回溯 | 最后一条 `user/message` 的识别 |
| 一句话 | 20 字以内说清这活在干嘛：进行中的待办 → 最后一条要求 → 上一轮提问 → 会话标题（模型摘要开启时用模型给的主线）。**与置顶原文同义时不重复输出** | `todo/write` / `user/message` / 本地或模型摘要 |
| 已经做到哪 | 只留**结论**：已完成待办、助手收尾结论、改动面（最高频 3 个文件）。过程话术（"我来看看"）一律丢 | `todo/write` / `assistant/message` / `tool/call` |
| 下一步 | 进行中优先，然后剩余待办；没有待办时**指回置顶原文**（不再复述整句），并提示先 `git status` | `todo/write` → `user/message` |
| 关键事实 | 五组，一行一条带次数：**改动/涉及的文件**、**跑过的关键命令**、**踩过的坑（错误原文首行）**、**约束（新会话必须遵守）**、结论与决定 | `tool/call` / `tool/result`（只看 `isError`）/ `user/message` |
| 更早的用户要求（供参考） | 更早 3 条用户消息压成一行、各截 600 字，仅供回溯；**最后一轮原话见置顶节**，重复条目自动去掉 | `user/message` |
| 最近几轮 | 一行一轮：要求 → 结论 | `turn/start` 划分轮次 |
| 注意事项 | 约束条款（去重后合并）+ 上次踩的坑 + 工具轨迹 + 工作目录 + 自查提醒 | 摘要 / `tool/call` |

**字数预算**：默认 `docBudget: 3000`。超了先整节删掉「最近几轮」，再删「更早的用户要求」——**「最后一轮要求（原文）」永远保留**；最后才硬截断并注明「完整内容见归档」。交接文档是路线图，不是会话副本。

**约束只留条款，不留整句**：用户原话「把 3 号模块补上，别动 lib/」在「注意事项」里只出现 `别动 lib/（×12）` 一条，最后一轮原话逐字留在置顶的「最后一轮要求」节里。

默认全部从源会话自己的事件日志生成（`sessionQuery`，只读），**不调模型**：不花 token、不拖慢 `turn/end`，也不会编造没给它的东西。想让模型把「改了 A + 加了 B + 测试全绿」合成一句人话，见下面的 `summarizer` 配置（默认关闭，失败/超时静默回落本地摘要）。

### 为什么以前是空的（v0.2.0 的真实缺陷）

三个结构性原因，都跟归档无关：

1. **用户消息被整段丢掉**。宿主真实事件形状是 `user/message → { content: [...] }`（**没有** `turn` 字段），轮次只出现在 `turn/start` / `turn/end` / `assistant/message` / `tool/call` 上。早先的提取器只认消息自带的 `data.turn`，于是所有用户消息都被过滤掉 —— 在一份真实的 8900 条事件日志里，**169 条 user/message，带 `data.turn` 的是 0 条**，`ask` 因此恒为空，文档只剩「（源会话没有留下明确的当前任务）」。
2. **待办永远是空的**。待办只来自 `todo/write` 事件，而这个宿主上 `tool-todo` 插件是 disabled 的 → 同一份日志里 `todo/write` 计数为 0。
3. **摘要基本没有**。同理 `compaction-basic` 常被关掉，`compaction/summary` 可能一次都没有。

v0.3.0 起：轮次由 `turn/start` 推出（`turnMap`），用户消息按当时的轮次归位；再加两条**一定存在**的材料 —— 逐字原始要求、工具调用轨迹 —— 以及文档头里的归档路径（新会话要原文就 `read` 那个文件）。归档本身从来不解决「文档为空」：归档只写不读，不写进文档头，新会话根本不知道它存在。

## 新会话是怎么起的

1. `agents.create({ sessionId, agentOptions, meta })` 建一个**空**会话，由宿主自己持久化；
2. 把新会话 attach 进 workspace（走 `agents.create` 时宿主不会自动挂，不 attach 侧栏项目区就找不到它）；
3. 再把交接文档通过 `agent.followup()` 投进去，**让它真的开始干活**。

宿主没有 `agents.create` 时，明确报原因，不建任何东西（旧上下文已经归档，归档路径会写在 detail 里）。

## 定时任务跟着交接走

归档旧会话会触发 `workspace/session-stop`，原生 `dsh-schedule` 会借它**删除**仍绑定旧会话的活跃任务。所以桥接在新会话已接手交接文档之后、旧会话归档之前，把这些任务改绑到新会话。

- **只动谁**：`status: "active"` 且 `target` 是旧会话的直接投递任务（`kind: "session"`）。暂停、已结束、别的会话，以及目标类型为 `new` 的任务都不动。
- **保留什么**：每次只用原生 `schedule.edit` 提交 `patch.target`，改指新会话；规则、时间、提示词、标题、任务类型、暂停状态全部原样保留。新会话 id 同时作为 actor 传入，原生会把它记入 `involvedSessionIds`。
- **翻页与并发**：按每页 500 条读取全部活跃任务，用 `expectedUpdatedAt` 做条件更新。遇到版本冲突就 `schedule.view` 重读后再改，每个任务最多提交 4 次。重读发现任务已被删除、暂停或改到别的目标就跳过，不覆盖用户同时改过的规则或时间。
- **失败不丢任务**：读取失败或任一匹配任务改绑失败时，结果的 `scheduleRetarget.pending` 为 `true`，**不归档旧会话**，因此宿主不会删掉剩余任务。新会话继续持有交接文档，日志 `schedule retarget pending` 列出失败的任务 id。自动交接在旧会话下一次 `turn/end` 时先重试改绑，成功后才归档；不会另建会话或再归档一次。
- **兼容**：`schedule` 是可选宿主服务，缺失或旧版没有 `list`/`edit` 时直接跳过。手动交接遇到改绑失败时，旧会话保持可见、任务保留，失败原因写入返回结果的 `detail`。

## 侧边栏会话名：写进新会话自己，再登记总线

字段是 **`session.title`** —— 扫宿主源码确认的：`@deepseek-ai/dsh-client-ui-workspace/lib/client.js:999` 渲染会话行用的是 `session.title?.trim()`；宿主里**没有** `displayName` / `customName`。手动改名走 `sessionTitle.rename()`，它 append 一条 `session/title` 事件、`source: { kind: 'user' }`；自动生成的标题是 `provider` / `fallback`。

**v0.11.2 之前这里是坏的**：交接只把名字登记进会话总线文件（`<项目>/.dsh-bus/names.json`），**从来没给新会话写过 `session/title`**。于是：

- 新会话在侧边栏**没有名字** → 宿主按「第一条用户消息的前几个词」生成 fallback 标题，而第一条用户消息就是交接文档，侧栏于是显示
  `# 任务：给 dsh 的量化会话配一`、`# session-a1977eb3-c94b…` 这类从文档抬头截出来的垃圾名
  （本机 `names.json` 里至今躺着 `"# session-784653d9-2d1d-4c3b-b1af-7e966bdfb545 (1)"` 这种残骸）；
- 下一代交接从新会话出发时，它只有 fallback 标题（不是 `user`），拿不到「手动名」，总线名又退回 UUID —— **名字一代比一代烂**。

现在的规则（`src/session-name.js`）：

- 读法：`sessionQuery.readTitleSnapshot(sessionId)`（活会话/历史会话都能读）→ 退回 `sessionTitle.get(session)`；
- 名字来源优先级：**手动名 → 任意来源的标题 → 源会话的总线注册名**。侧边栏显示的那一行才是要保留的东西，所以自动标题也继承；
- 洗一遍再用：去 Markdown 抬头（`# ` / `> `）、压成一行、限长 64 字符；**纯会话 id 不算名字**（`session-xxxx`、`session-xxxx (1)` 一律丢弃），不让历史垃圾继续传；
- 新会话写入：`sessionTitle.rename(新会话, 名字)`，`source.kind === 'user'` —— 名字钉在新会话身上，侧栏第一屏就对，下一代继续继承；
- 总线注册：用同一个名字；旧会话的登记若也是这个名字，先摘掉（名称转移）；
- 名字被**别的**会话占用：退让成 `<名>-2`、`-3`……，绝不覆盖别人的登记；
- 没有可继承的名字：不动新会话标题（交给宿主生成），总线名回退新会话 id（UUID）。

## 怎么开

```json
// <项目>/.dsh-bridge.json
{
  "enabled": true,
  "autoHandoff": true,
  "handoffRounds": 30,
  "archiveDir": ".dsh-archive",
  "handoffDir": "",
  "handoffFileName": "",
  "todoLimit": 8,
  "recentTurns": 3,
  "docBudget": 3000,
  "roundsMode": "turn",
  "docTitle": "session",
  "summarizer": { "mode": "local", "timeoutMs": 12000 },
  "openNewSession": true
}
```

| 键 | 默认 | 含义 |
|---|---|---|
| `enabled` | `true` | 文件不存在也算开启；`false` = 自动交接与手动触发都停 |
| `autoHandoff` | `true` | `false` = 只保留手动触发 |
| `handoffRounds` | `30` | 跑到第几轮强制交接（1–500）；**每次判断前重读，改完下一轮生效** |
| `archiveDir` | `.dsh-archive` | 归档目录，相对项目根；也可给绝对路径 |
| `handoffDir` | `""` | 交接提示词文件目录；空 = 环境变量 `DSH_CONTEXT_BRIDGE_HANDOFF_DIR`，再空 = `~/.dsh/dsh-context-bridge/handoffs`。可绝对路径，也可相对项目根 |
| `handoffFileName` | `""` | 提示词文件命名模板；空 = 环境变量 `DSH_CONTEXT_BRIDGE_HANDOFF_FILE_NAME`，再空 = `handoff-{stamp}-{sessionId8}.md`。**必须保留 `{stamp}` 与 `{sessionId8}`** |
| `todoLimit` | `8` | 文档里最多列几条待办 |
| `recentTurns` | `3` | 总结最近几轮 |
| `docBudget` | `3000` | 交接文档正文字数预算（400–30000）；超了先砍「最近几轮」整节 |
| `roundsMode` | `"turn"` | `turn` = 按宿主轮次（含评审重试/中断）；`user` = 只数含**真人消息**的轮（`source.kind === "user"`，插件注入的评审/时间快照不算） |
| `docTitle` | `"session"` | 抬头。`session` = 直接写**原会话名**（手动名优先，其次标题；都没有就不写抬头）；`""`/`false` = 不写抬头；其它文本 = `# <文本>：<项目名>`。识别交接文档不依赖抬头（靠归档指针与小节结构） |
| `summarizer` | `{mode:"local"}` | `local` = 纯本地规则压缩；`llm` = 额外调一次模型做真人话压缩，**有 `timeoutMs` 上限，失败静默回落 local** |
| `openNewSession` | `true` | 交接后把界面切到新会话 |

改配置不需要重启：每次 `turn/end` 判断前都会重新读这个文件。

## 交接提示词文件

交接不再只是把上下文原样传下去。**在投递交接文档之前**多了一步：用一次模型调用，
把「最后一轮用户要求 + 这轮已经得出的结论」写成一份提示词文件落到磁盘，交接文档里
带上这份文件的绝对路径，直接能定位。

不管模型返回什么，这四节一定齐：

`# 交接提示词` / `## 最后一轮要求`（最后一轮 user 消息原文，包在围栏里，一字不改）/
`## 已达成结论`（只写已确认的事实）/ `## 未完成 / 约束`（待办**编号成有序步骤**——
含「先做 A 再做 B、不要跳过 A」的显式顺序——加上硬约束）/
`## 下一步起始提示词`（可直接粘进新会话的一段话——**开头就是前置校验**：
动手前先核对 git status、项目测试、以及上一轮声称已落盘的产物是否真的存在）。
模型输出认不出小节时，那段文字保留在「已达成结论」里，缺的节用本地摘要补齐 ——
不丢内容，也不留空节。

模型调用失败（超时、报错、没有模型服务）时文件走本地拼装，且 **`## 已达成结论` 优先取
最后一轮助手回复原文**（`facts.conclusion`），其次才回落本地摘要关键词 ——「改动集中在 X」
这类碎片永远排在结论原文之后。该原文节带显式标注「事实与建议可能混排」，新会话把
「建议/待定」当参考而不是当事实。

| | |
|---|---|
| 目录 | `<项目>/.dsh-bridge.json` 里的 `handoffDir`；空 → 环境变量 `DSH_CONTEXT_BRIDGE_HANDOFF_DIR` → `~/.dsh/dsh-context-bridge/handoffs`（`os.homedir()` 拼出来，没有写死用户名） |
| 命名 | `handoffFileName`，默认 `handoff-{stamp}-{sessionId8}.md`；`{stamp}` = 本地时间 `YYYYMMDD-HHMMSS`，`{sessionId8}` = 会话 id 去掉 `session-` 前缀后前 8 位 |
| 模板校验 | 缺任一占位符，或含 `/`、`\`、`..` → 告警 + 退回默认模板（`status()` 里 `handoffFileNameSource: "fallback"`） |
| 覆盖 | 从不覆盖。同一秒内第二次交接 → `…-2.md`、`…-3.md` |
| 落盘 | 目录不存在先 `mkdir({recursive:true})`，然后写 `<name>.tmp` 再 `rename`（原子写，不会留下半截文件） |
| 路径回写 | ① 文档里 `## 交接提示词文件` 一节（绝对路径 + 来源 `llm`/`local` + 字节数）；② 同目录 `handoffs.jsonl` 台账；③ 插件日志 `[dsh-context-bridge] 交接提示词已生成：<绝对路径>（来源：llm，1234 bytes）` |
| 失败 | fail-open：目录不可写、模型超时或报错 → 只留一条 warn，交接照常继续；没有模型服务时用本地摘要拼装，文件照样生成 |
| 权限 | DSH 进程要对那个目录有**写 + rename** 权限。只读目录、盘满、路径其实是个文件，都只告警，不崩 |

`status()` 还会给出 `handoffDirPath`、`handoffDirSource`（`config`/`env`/`default`）、
`handoffFileNameTemplate`、`handoffFileNameExample`，以及 `handoffLastFile`（从台账读回的最近一次路径）
—— 不触发交接也能知道下一个文件会落在哪，也能查到上一个。
另外给三个时间锚点：`parentSession`（本会话由交接创建）、`handoffState`（`continued`/`armed`/`idle`）、
`handoffLastAt`（上次交接时间）—— 面板首行据此直接答「这是交接前还是交接后」，不用翻归档目录猜。

## 界面

- 会话行 `…` 菜单里有「上下文交接」与「自动交接轮次」两行，加侧栏一个面板图标；面板首行是**交接状态**（交接后新会话 / 自动交接待触发还剩 N 轮 / 手动 + 上次交接时间），下面依次是 项目 / 开关 / 触发方式 / 当前轮次 / 归档目录 / 总线名；
- 都走官方 slot 注册。Client 半**没有 DOM 变更观察器、不手动操纵宿主容器、不测量布局、不跑定时器** —— 由 `tests/client-safety.test.mjs` 静态扫描把关，任何一条重新出现，测试就失败。（姊妹插件 dsh-session-send 的菜单兜底曾造成「插入 → 重渲染」自激，打开模型菜单时锁死渲染主线程；本插件的结构让那个 bug 无法在这里复现。）

## 已知边界

- 只覆盖**会话日志里存在的事实**。只在人脑子里、没落盘的东西不在里面。
- `agents.create` / `workspaceRegistry.archiveSession` 是宿主 API；不提供的宿主上，插件会说明原因，不会假装成功（归档文件仍然会写）。
- 新会话继承的是 cwd 和 `parentSession` 指向，不是完整父历史 —— 完整历史在归档 JSON 里。
- 自动交接是「一轮收尾就换会话」，不做压缩判断。要「先压缩、压不动才换」，把 `autoHandoff` 关掉、只在需要时手动点。
- 「30 轮」数的是宿主轮次，不是人说话的次数：一个请求被评审插件打回重做 3 次，就是 3 轮。觉得换得太勤，`roundsMode: "user"` 或把 `handoffRounds` 调大。
- 同一个会话**只交接一次**。已交接的会话后续轮只用来补做待重试的定时任务改绑与「移出活跃列表」，不会再生成第二份归档、第二个新会话。改绑失败后若旧会话再也没有完成下一轮，它会保持可见等待人工处理——任务保留，不会被静默删除。
- 定时任务迁移只覆盖原生 `dsh-schedule` 的会话目标。手动交接若报告改绑待重试，请先看结果/日志列出哪些任务，并改绑或处理后，再归档旧会话。

## 会话日志修复工具

`scripts/` 里另有两个独立的日志修复脚本（纯 Python + `zstandard`，不依赖宿主），
用来修「已经写坏、打开就报 corrupt」的 `session.v4.jsonl.zstd`：

| 脚本 | 修的病灶 | 宿主报错 |
|---|---|---|
| `fix-surface-head.py` | `user/message` 占了 surface 首家，system 之后才到 | `system/message requires a protected first surface head` |
| `fix-step-coords.py` | 同一 turn 里 `step/start` 的编号重复/跳号 | `step/start does not match the open turn and next step` |

用法都一样：先不加参数干跑看它打算改哪几段，确认后加 `--apply` 落盘（自动备份
`session.v4.jsonl.zstd.bak-*`）。两个脚本都只改结构坐标，不动任何消息内容。

```bash
python scripts/fix-step-coords.py "C:/Users/<你>/.dsh/sessions/<项目>/<会话>" --apply
```

修复后如何自证：用宿主自己的校验器跑一遍（`@deepseek-ai/dsh-session` 的
`adoptSessionEvent`、`@deepseek-ai/dsh-session-format-v3-to-v4` 的
`restoreReleasedV4Artifact`、`Session.fromRestore`），三关全过再重开会话。

## 许可

MIT
