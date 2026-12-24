**English** · [简体中文](./README.zh.md)

# dsh-context-bridge

**Automatic** session handoff for DSH. When a session reaches **30 turns**
(`handoffRounds`, configurable), the plugin hands off on that turn's `turn/end`:
the old session's **complete context** (system prompt, user/assistant history,
tool results) is serialised into an archive JSON, a compact handoff document —
current goal, what is done, what is next, project facts — is delivered to a new
session, that session is registered on the session bus under **the name shown in
the sidebar**, active timed tasks bound to the old session are moved to the new
session, and the old session is archived out of the active list. Manual
triggering (menu row / panel button) still works.

**Why rounds and not tokens**: token counts swing wildly with tool output, so one
threshold means very different amounts of work in two sessions; the turn number is
a sequence the host maintains itself (`turn/start`), stable and reproducible, and
the plugin needs no counter state of its own.

**Live threshold**: the config is re-read before every decision, with no caching,
so changing `handoffRounds` from 30 to 40 mid-session takes effect on the next
turn — no restart.

Default **on**: no config file means 30 rounds and `.dsh-archive`. To disable
automatic handoff in a project write `{"autoHandoff": false}`; to disable the
plugin entirely write `{"enabled": false}`.

---

## Choose the round threshold from the menu

Both the session row "..." menu and the handoff panel offer **15 / 20 / 25 / 30 / 40 / 50** rounds. One click writes `handoffRounds` into the project's `.dsh-bridge.json` (all other hand-written fields are left untouched) and takes effect on the next `turn/end` — no restart. For any other value (1–500), edit the config file.

## When it triggers

| Path | Trigger | Notes |
|---|---|---|
| Automatic | `turn/end` on `session/event`, current round ≥ `handoffRounds` | Only after a turn **finishes** — never mid-turn, which would swallow the reply to the message you just sent. Rounds are the host's `turn/end` count by default (`roundsMode: "turn"`, which includes review retries and interrupted turns); set `roundsMode: "user"` to count only turns that carry a human message. The log shows `handoff triggered at round 30` |
| Manual | **上下文交接：生成并续接** in the session `…` menu / **立即交接** in the panel | Human judgement still wins: click to hand off early |
| Change rounds | **自动交接轮次：30 轮 ▸** (15/20/25/30/custom) in the session `…` menu, or the dropdown in the panel | Writes `handoffRounds` into `<project>/.dsh-bridge.json`; applies on the next turn, no restart |

Each round is attempted **at most once** per session. If archiving fails the whole
handoff aborts (no session, no bus registration, the old session keeps running)
and the same disk error is not retried on every later turn.

## What a handoff does

1. **Archive the old context** (first, and fatal on failure):
   `<project>/.dsh-archive/<session_id>-<timestamp>.json` with `session_id`,
   `archive_time`, `context_snapshot` (every raw event: system prompt,
   user/assistant history, tool results). Atomic tmp + rename, never a half JSON.
2. **Create the new session**: `agents.create({ sessionId, agentOptions, meta: { cwd, parentSession } })`
   with **no seed** (a `user/message` in the seed occupies the protected surface
   head and writes an unreadable log).
3. **Give the new session the name** — `sessionTitle.rename(newSession, name)`,
   which appends `session/title` with `source.kind === 'user'`. This is the row the
   sidebar renders, and it is what the *next* handoff inherits. It runs **before**
   `attach` and `followup` on purpose: the host only generates its fallback title
   while a session has no title at all, so a late write would be pre-empted by the
   handoff document's heading (the v0.11.2 defect, see below).
4. **Register on the bus** under the same name, removing the old session's entry
   first; with nothing to inherit it falls back to the new session id (UUID).
5. **Deliver the handoff document** via `agent.followup()` so the session starts
   working.
6. **Move timed tasks to the new session**: active tasks in native `dsh-schedule`
   whose target is the old session are retargeted to it before the old session is
   archived. This step is skipped when the host has no schedule service. See
   [Timed tasks follow the handoff](#timed-tasks-follow-the-handoff).
7. **Hide the old session**: `workspaceRegistry.archiveSession()`. If the old
   session still has a **running turn** (`turn/start` without `turn/end`) the
   plugin does not cut it off: the archive is written and the move out of the
   active list is retried on the next `turn/end` (a session is never handed off
   twice). With no running turn it retries `{ stopActivity: true }` on failure.
   It leaves the active list but stays recoverable from the archive file.

The failure branches for each step live in `runHandoff` (`src/handoff-host.js`);
the order is not interchangeable.

## What it produces

A Markdown document, deliberately short, that quotes raw text only in the archive
pointer line — details are delegated to the archive file:

| Section | Content | Source |
|---|---|---|
| heading | by default **the source session's own name** (manual sidebar title first, then the session title); no heading at all when the session has no name — see `docTitle` |
| header | source title/id, bus name, **archive file path**, scale (turns / events) | archive result |
| **previous conclusion (verbatim · complete)** | the assistant's **final reply** of the triggering round, unsummarised (budget = 50% of the doc budget, max 2400 chars); sits right after the pinned request so the new session continues instead of redoing finished work | last `assistant/message` (reasoning stripped) |
| one-line summary | the in-progress todo, else the user's last request | `todo/write` / `user/message` / local or model digest |
| **last request (verbatim · do this)** | pinned near the top, **line breaks and wording preserved** (up to 1800 chars); harness-injected system-reminders / runtime snapshots stripped | last `user/message` |
| what is done | conclusion-only: completed todos, assistant wrap-ups, changed-file surface | `todo/write` / `assistant/message` / `tool/call` |
| next step | in-progress todo first, then remaining todos; falls back to the last request | `todo/write` → `user/message` |
| key facts | changed files, commands, errors, constraints, decisions — one line each with counts | `tool/call` / `tool/result` / `user/message` |
| earlier requests (for reference) | earlier 3 user messages squashed to one line (600 chars each); duplicates of the pinned last request are omitted | `user/message` |
| recent turns / watch-outs | one line per turn; constraints, gotchas, tool trail, cwd, self-check reminders | turns / digest / `tool/call` |

**Budget**: default `docBudget: 3000`. When exceeded, the document first drops "recent turns", then "earlier requests" — the **verbatim last request is never dropped** — and only then hard-truncates with a "see the archive" note. The handoff document is a route map, not a copy of the conversation.

Generated from the source session's own event log (`sessionQuery`, read-only), not
from a model call: it costs no tokens and cannot invent facts it was not given.

### Why it used to come out empty (a real v0.2.0 defect)

Three structural causes, none of them related to archiving:

1. **User messages were dropped entirely.** The host's real event shape is
   `user/message → { content: [...] }` — **no `turn` field**; turns live on
   `turn/start` / `turn/end` / `assistant/message` / `tool/call`. The old extractor
   only accepted a message's own `data.turn`, so every user message was filtered
   out: in one real 8,900-event log, **169 user messages, 0 of them carrying
   `data.turn`** — `ask` was therefore always empty and the document said only
   "(the source session left no current task)".
2. **Todos were always empty.** They only come from `todo/write`, and this host has
   the `tool-todo` plugin disabled — the same log has 0 `todo/write` events.
3. **Summaries were mostly missing.** `compaction-basic` is often off too, so
   `compaction/summary` may never appear.

Since v0.3.0 turns are derived from `turn/start` (`turnMap`) and messages are
stamped with the turn they belong to; two materials that **always** exist are added
(verbatim requests, tool-call trail) plus the archive path in the header, so the new
session can `read` the archive for full text. Archiving alone never solved this:
the archive is write-only, and without that header line the new session does not
even know the file exists.

## How the new session is started

1. `agents.create({ sessionId, agentOptions, meta })` creates an **empty** session,
   persisted by the host. It resolves `{ agent, dispose }`; `agent.session` is the
   exact instance the host stores, which is what `sessionTitle.rename()` requires.
2. **The sidebar name is written onto that session** (`session/title`,
   `source.kind === 'user'`) — before anything can generate a fallback title.
3. The session is attached to the workspace (the host does not auto-attach sessions
   created through `agents.create`, and without it the sidebar project group never
   shows it).
4. The handoff document is then delivered through `agent.followup()` so the
   session starts working.

If the host has no `agents.create`, the run fails with an explicit message and
creates nothing (the old context is already archived; its path is in the detail).

## Timed tasks follow the handoff

Archiving the old session emits `workspace/session-stop`; native `dsh-schedule`
uses it to **delete** active tasks still targeting that session. The bridge
therefore moves those tasks after the successor has accepted the handoff
document and **before** archiving the old session.

- **Scope**: only tasks with `status: "active"` and a direct
  `target: { kind: "session", sessionId: <old> }`. Paused, ended, unrelated
  sessions and `kind: "new"` tasks are untouched.
- **Preservation**: each update uses native `schedule.edit` with only
  `patch.target` pointing at the new session. The rule, timing, prompt, title,
  kind and pause state stay as they are. The new session id is also passed as
  the actor so native records it in `involvedSessionIds`.
- **Paging and concurrency**: the bridge pages through all active tasks in
  batches of 500 and edits with `expectedUpdatedAt`. On a version conflict it
  re-reads with `schedule.view` and retries, up to four edit attempts per task.
  If the task was deleted, paused or retargeted elsewhere in the meantime, it is
  skipped. A changed rule or timing is preserved because the stale snapshot is
  never written over it.
- **Failure keeps the tasks alive**: if listing fails or any matching task
  cannot be retargeted, `scheduleRetarget.pending` is `true` and the old session
  is **not archived**, so native does not delete the remaining tasks. The new
  session keeps the handoff and the warning
  `schedule retarget pending` names the failed task ids. On the automatic path,
  the next completed turn of the old session retries the rebind first and only
  then archives it; it does not create another session or archive again.
- **Compatibility**: `schedule` is optional. A host without it, or without the
  `list`/`edit` methods, simply skips this step. A manual handoff that hits a
  retarget failure leaves the old session visible with the tasks intact and
  reports the failure in its result detail.

## Sidebar name: written onto the new session, then registered on the bus

The field is **`session.title`** — confirmed by reading the host source:
`@deepseek-ai/dsh-client-ui-workspace/lib/client.js:999` renders session rows from
`session.title?.trim()`; there is no `displayName` / `customName`. Renaming goes
through `sessionTitle.rename()`, which appends a `session/title` event with
`source: { kind: 'user' }`; generated titles are `provider` / `fallback`.

**Before v0.11.2 this was broken.** A handoff only wrote the name into the bus
registry file (`<project>/.dsh-bus/names.json`) and **never onto the new session**,
so:

- the new session had **no title**, and the host generated a fallback from the
  first user message — which is the handoff document. The sidebar then showed
  `# 任务：给 dsh 的量化会话配一` or `# session-a1977eb3-c94b…` — junk cut out of
  the document heading (this machine's `names.json` still holds
  `"# session-784653d9-2d1d-4c3b-b1af-7e966bdfb545 (1)"` from that era);
- the next handoff started from that session, found only a `fallback` title (not
  `user`), so the bus name fell back to a UUID — **the name degraded generation
  after generation**.

The rules now (`src/session-name.js`):

- Read path: `sessionQuery.readTitleSnapshot(sessionId)` (live or historical) →
  `sessionTitle.get(session)`;
- Name source, in order: **manual title → any title → the source session's bus
  name**. The sidebar row is what users see, so generated titles are inherited too;
- Every candidate is sanitised: Markdown heading/quote markers stripped, folded to
  one line, clipped to 64 characters, and **a bare session id is not a name**
  (`session-xxxx`, `session-xxxx (1)` are dropped) so old junk stops propagating;
- New session: `sessionTitle.rename(newSession, name)` with
  `source.kind === 'user'` — the name is pinned to the session, correct on the
  sidebar's first render and inherited by the next generation;
- Bus: registered under the same name; the old session's entry is dropped when it
  held that same name (name transfer);
- If another session holds that name: fall back to `<name>-2`, `-3`, … and never
  overwrite someone else's registration;
- Nothing to inherit: no title is written (the host generates one) and the bus name
  falls back to the new session id (UUID).

## Enabling it

```json
// <project>/.dsh-bridge.json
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

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `true` | missing file counts as enabled; `false` stops both automatic and manual handoff |
| `autoHandoff` | `true` | `false` keeps manual triggering only |
| `handoffRounds` | `30` | hand off at this round (1–500); **re-read before every decision, so a change applies on the next turn** |
| `archiveDir` | `.dsh-archive` | archive directory, relative to the project root or absolute |
| `handoffDir` | `""` | directory for the generated prompt files; empty = env `DSH_CONTEXT_BRIDGE_HANDOFF_DIR`, then `~/.dsh/dsh-context-bridge/handoffs`. Absolute, or relative to the project root |
| `handoffFileName` | `""` | name template for prompt files; empty = env `DSH_CONTEXT_BRIDGE_HANDOFF_FILE_NAME`, then `handoff-{stamp}-{sessionId8}.md`. Must keep both `{stamp}` and `{sessionId8}` |
| `todoLimit` | `8` | todos listed in the document |
| `recentTurns` | `3` | turns summarised into the document |
| `docBudget` | `3000` | body character budget (400–30000); when exceeded the "recent turns" section is dropped first, then the text is hard-truncated |
| `roundsMode` | `"turn"` | `turn` = host rounds (review retries and interrupted turns count); `user` = only rounds containing a **human** message (`source.kind === "user"`; plugin-injected reviews and time snapshots do not count) |
| `docTitle` | `"session"` | heading. `session` = the **source session's name** (manual title first, then session title; omitted when there is none); `""`/`false` = no heading; any other text = `# <text>：<project>` |
| `summarizer` | `{mode:"local"}` | `local` = deterministic rule-based compression; `llm` = one extra model call to phrase the digest, bounded by `timeoutMs` and silently falling back to `local` on timeout/error |
| `openNewSession` | `true` | navigate the UI to the new session after it is created |

No restart is needed after a config change: the file is re-read before every
`turn/end` decision.

## Handoff prompt file

Handing off used to forward context as-is. It now adds one step **before the
document is delivered**: one model call turns *the last user request plus the
conclusions already reached* into a prompt file on disk, and the handoff document
carries that absolute path so you can open it directly.

Four sections are always present, whatever the model returns:

`# 交接提示词` / `## 最后一轮要求` (the last user message verbatim, inside a
fence, never rewritten) / `## 已达成结论` (only confirmed facts) /
`## 未完成 / 约束` (todos as **numbered ordered steps** — "do A before B, never
skip A" — plus hard constraints) /
`## 下一步起始提示词` (a block you can paste straight into the new session —
it **starts with a precondition check**: verify `git status`, the tests, and
that artifacts the previous round claimed to have landed really exist before
touching anything). If the model answers with no recognisable sections, that
text is kept under "conclusions" and the missing parts are filled from the local
digest — nothing is discarded, no section is left empty.

When the model call fails (timeout, error, no service), the file is assembled
locally and **`## 已达成结论` takes the last assistant message verbatim**
(`facts.conclusion`) before falling back to digest keywords — keyword fragments
like "改动集中在 X" never outrank the actual conclusion. That verbatim section
is prefixed with an explicit note that facts and suggestions may be mixed, so
the new session treats "建议/待定" content as reference, not as fact.

| | |
|---|---|
| Directory | `handoffDir` in `<project>/.dsh-bridge.json`; empty → env `DSH_CONTEXT_BRIDGE_HANDOFF_DIR` → `~/.dsh/dsh-context-bridge/handoffs` (built from `os.homedir()`) |
| Name | `handoffFileName`, default `handoff-{stamp}-{sessionId8}.md`; `{stamp}` = local `YYYYMMDD-HHMMSS`, `{sessionId8}` = session id without its `session-` prefix, 8 chars |
| Template guard | missing either placeholder, or containing `/`, `\` or `..` → warning + default template (`status()` shows `handoffFileNameSource: "fallback"`) |
| Overwrites | never; the same name in the same second becomes `…-2.md`, `…-3.md` |
| Write | `mkdir({recursive:true})` when the directory is missing, then `write <name>.tmp` + `rename` (atomic, no half files) |
| Path back | `## 交接提示词文件` in the document (absolute path, source `llm`/`local`, bytes), the `handoffs.jsonl` ledger next to the files, and the plugin log: `[dsh-context-bridge] 交接提示词已生成：<abs path>（来源：llm，1234 bytes）` |
| Failure | fail-open: unwritable directory, model timeout or model error → one warning, the handoff still runs; with no model service the file is assembled locally |
| Permissions | the DSH process needs write **and rename** in that directory. Read-only dir, full disk, or a path that is a file all produce a warning, never a crash |

`status()` also reports `handoffDirPath`, `handoffDirSource`
(`config`/`env`/`default`), `handoffFileNameTemplate`, `handoffFileNameExample`
and `handoffLastFile` (the newest path read back from the ledger), so you can see
where the next file will land — and what the last one was — without triggering a
handoff. It also reports the temporal anchors `parentSession` (this session was
created by a handoff), `handoffState` (`continued` / `armed` / `idle`) and
`handoffLastAt` (when the last handoff happened), so the panel can answer
「交接前还是交接后」on its first row instead of making you guess from the
archive directory alone.

## UI

- The session `…` menu rows (handoff + rounds selector) and a sidebar panel icon; the panel shows
  交接状态 (first row: continued / armed / idle + last handoff time) / project /
  switch / trigger mode / current round / archive dir / bus name.
- Both are registered through the official slot registry. The client half has
  **no DOM-mutation observer, no manual container manipulation, no layout
  measurement, no timers** — enforced by `tests/client-safety.test.mjs`, which
  fails if any of those reappear. (A sibling plugin's menu fallback once created
  an insert/re-render loop that locked the renderer main thread when the model
  menu opened; this plugin is shaped so that bug cannot be reproduced here.)

## Known limits

- The handoff covers what is **durable in the session log**. Work that only lives
  in your head is not in it.
- `agents.create` / `workspaceRegistry.archiveSession` are host APIs; on a host
  without them the plugin reports the reason instead of pretending to succeed
  (the archive file is still written).
- The new session inherits the cwd and the source session as `parentSession`, not
  the full parent history — that lives in the archive JSON.
- "Round 30" counts host turns, not human messages: one request bounced three
  times by a review plugin is three rounds. If it swaps too eagerly, set
  `roundsMode: "user"` or raise `handoffRounds`.
- A session is handed off **once**. Later turns only retry a pending task
  rebind and the move out of the active list; they never produce a second
  archive or a second new session. If the old session never completes another
  turn after a rebind failure, it stays visible for manual recovery — the tasks
  are preserved rather than silently deleted.
- Scheduled-task migration covers native `dsh-schedule` session targets only.
  After a manual handoff with a pending rebind, inspect the result/log and
  retarget the listed tasks before archiving the old session.
- Automatic handoff swaps sessions at a turn boundary and makes no compaction
  judgement. To keep "compact first, hand off only if that stops helping", set
  `autoHandoff: false` and click when you decide.

## License

MIT
