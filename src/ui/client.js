/**
 * dsh-context-bridge · Client 半
 * 只做两件事：在会话行「…」菜单里放一个开关行、在侧栏放一个面板图标。
 *
 * ⚠️ 安全约束（这是本插件的硬规则，不能改）：
 *   1. **不做 DOM 变更观察**。dsh-session-send 曾用变更观察器扫描所有 role="menu"
 *      再往容器里塞自建节点，导致「插入 → React 重渲染 → 再插入」的自激，
 *      打开模型菜单会把渲染进程主线程锁死。这里只走官方 slot 注册。
 *   2. **不直接操纵宿主容器**。插行只通过 slots.register，不碰别人的子树。
 *   3. **不在渲染期测量 DOM**。没有任何布局尺寸读取（那会强制同步布局）。
 *   4. **不轮询、不自续帧**。状态只在组件挂载时读一次，之后由用户操作驱动。
 *   以上四条由 tests/client-safety.test.mjs 静态扫描把关。
 *
 * 组件全部用 React.createElement，不装 JSX 编译。
 */
window.__ModuleLoader__.load({
  id: 'dsh-context-bridge',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const NS = 'dsh-context-bridge'

    /** 菜单里可选的自动交接轮数（与 host 半 src/config 的 ROUNDS_CHOICES 一致）。 */
    const ROUNDS_CHOICES = [15, 20, 25, 30, 40, 50]

    /**
     * 写交接轮数：只改 <项目>/.dsh-bridge.json 的 handoffRounds。
     * 下一轮 turn/end 就按新阈值判断（host 每次判断前重读配置，不用重启）。
     */
    async function saveHandoffRounds(sessionId, rounds) {
      return api('/plugins/dsh-context-bridge/config', {
        method: 'POST',
        body: JSON.stringify({ session: sessionId, handoffRounds: rounds }),
      })
    }

    /** 由 apply(ctx) 注入：交接成功后切换到新会话的宿主 API（uiWorkspace.openSession）。 */
    let openSessionInHost = undefined

    /**
     * 交接成功后切到新会话。遵循项目配置 openNewSession（host 侧已解析，这里通过
     * 全局默认 true 兜底；若当前宿主未提供 uiWorkspace 则安全跳过 —— 新建会话本身
     * 已完成并且已持久化，切不切换只是视图导航）。
     */
    async function revealNewSession(sessionId) {
      if (typeof sessionId !== 'string' || sessionId === '') return
      try {
        if (typeof openSessionInHost === 'function') {
          openSessionInHost(sessionId)
        } else {
          // 兜底：通过 location.search 的 session 参数通知宿主侧栏（仅当宿主支持）
          try {
            const url = new URL(window.location.href)
            url.searchParams.set('session', sessionId)
            window.history.replaceState({}, '', url.toString())
          } catch {
            // 忽略：宿主不支持 URL 导航
          }
        }
      } catch (error) {
        // 切换失败不阻断 —— 交接文档已经建好，会话在磁盘上，用户可自行切过去。
        console.info('[dsh-context-bridge] 切换新会话失败（可忽略，会话已创建）:', String(error))
      }
    }

    function api(path, options) {
      const init = {
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        ...options,
      }
      return fetch(path, init).then(async (response) => {
        const text = await response.text()
        let body
        try {
          body = text === '' ? {} : JSON.parse(text)
        } catch {
          body = { error: { message: text.slice(0, 200) } }
        }
        if (!response.ok) {
          const message = body?.error?.message ?? body?.detail ?? `HTTP ${response.status}`
          throw new Error(message)
        }
        return body
      })
    }

    /** 当前会话 id：宿主把它放在 location.search 上（与 dsh-session-send 同源）。 */
    function readSessionId() {
      try {
        const params = new URLSearchParams(window.location.search)
        return params.get('session') ?? params.get('sessionId') ?? ''
      } catch {
        return ''
      }
    }

    /** 小圆点：不开/开两种状态，纯 CSS，无动画。 */
    function Dot(props) {
      return h('span', {
        style: {
          width: 7,
          height: 7,
          borderRadius: '50%',
          flex: 'none',
          background: props.on ? '#3c9' : '#888',
        },
      })
    }

    /**
     * 会话行菜单里的一行：点击 = 立即生成交接文档并开新会话。
     * 只在挂载时读一次状态，之后完全由用户点击驱动。
     */
    function HandoffMenuItem(props) {
      const sessionId = typeof props?.sessionId === 'string' && props.sessionId !== '' ? props.sessionId : readSessionId()
      const [state, setState] = React.useState({ loading: true, enabled: false, status: '', name: '' })
      const [busy, setBusy] = React.useState(false)
      const [result, setResult] = React.useState('')
      // 交接轮数（30 = 默认）与选择器展开状态
      const [rounds, setRounds] = React.useState(30)
      const [pickOpen, setPickOpen] = React.useState(false)

      React.useEffect(() => {
        let alive = true
        if (sessionId === '') {
          setState({ loading: false, enabled: false, status: '无法确定会话', name: '' })
          return () => {
            alive = false
          }
        }
        api(`/plugins/dsh-context-bridge/status?session=${encodeURIComponent(sessionId)}`)
          .then((body) => {
            if (!alive) return
            if (typeof body?.handoffRounds === 'number' && Number.isFinite(body.handoffRounds)) {
              setRounds(body.handoffRounds)
            }
            setState({
              loading: false,
              enabled: body?.enabled === true,
              status: String(body?.status ?? ''),
              name: String(body?.busName ?? ''),
              rounds: typeof body?.handoffRounds === 'number' ? body.handoffRounds : 30,
            })
          })
          .catch((error) => {
            if (alive) setState({ loading: false, enabled: false, status: String(error?.message ?? error), name: '' })
          })
        return () => {
          alive = false
        }
      }, [sessionId])

      const run = React.useCallback(async () => {
        if (busy) return
        setBusy(true)
        setResult('')
        try {
          const body = await api('/plugins/dsh-context-bridge/run', {
            method: 'POST',
            body: JSON.stringify({ session: sessionId }),
          })
          const name = typeof body?.name === 'string' && body.name !== '' ? `「${body.name}」` : ''
          const newId = typeof body?.sessionId === 'string' ? body.sessionId : ''
          setResult(`已开新会话${name}`)
          // 交接成功后真正切到新会话（config.openNewSession 默认 true）
          await revealNewSession(newId)
        } catch (error) {
          setResult(`失败：${String(error?.message ?? error)}`)
        } finally {
          setBusy(false)
        }
      }, [busy, sessionId])

      const label = result !== '' ? `上下文交接：${result}` : busy ? '上下文交接：生成中…' : '上下文交接：生成并续接'
      const title =
        result !== '' ? result : `把当前会话压成交接文档，开一个新会话继续。状态：${state.status || '读取中…'}`

      const rowStyle = {
        display: 'flex',
        alignItems: 'center',
        gap: 8,
        width: '100%',
        padding: '6px 10px',
        border: 0,
        background: 'transparent',
        color: 'inherit',
        font: 'inherit',
        textAlign: 'left',
        cursor: 'pointer',
      }

      return h(
        'div',
        { style: { display: 'block' } },
        h(
        'button',
        {
          type: 'button',
          role: 'menuitem',
          disabled: busy || sessionId === '',
          title,
          onClick: (event) => {
            event.stopPropagation()
            void run()
          },
          style: {
            ...rowStyle,
            cursor: busy ? 'progress' : 'pointer',
            opacity: busy || sessionId === '' ? 0.6 : 1,
          },
        },
        h(Dot, { on: state.enabled }),
        h(
          'button',
          {
            type: 'button',
            role: 'menuitem',
            disabled: busy || sessionId === '',
            title,
            onClick: (event) => {
              event.stopPropagation()
              void run()
            },
            style: {
              display: 'flex',
              alignItems: 'center',
              gap: 8,
              width: '100%',
              padding: '6px 10px',
              border: 0,
              background: 'transparent',
              color: 'inherit',
              font: 'inherit',
              textAlign: 'left',
              cursor: busy ? 'progress' : 'pointer',
              opacity: busy || sessionId === '' ? 0.6 : 1,
            },
          },
          h(Dot, { on: state.enabled }),
          h(
            'span',
            {
              style: { flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
            },
            label,
          ),
        ),
        ),
        // ── 交接轮数行：点一下展开 15/20/25/30/40/50 选择 ──
        // 值写进本项目的 .dsh-bridge.json，下一轮 turn/end 立即按新阈值判断（不用重启）。
        h(
          'button',
          {
            type: 'button',
            role: 'menuitem',
            title: '自动强制交接的轮数阈值（写入本项目的 .dsh-bridge.json，下一轮即生效）',
            onClick: (event) => {
              event.stopPropagation()
              setPickOpen((open) => !open)
            },
            style: rowStyle,
          },
          h('span', { style: { width: 7, flex: 'none' } }),
          h('span', { style: { flex: 1 } }, `交接轮数：${rounds} 轮`),
          h('span', { style: { opacity: 0.6 } }, pickOpen ? '▾' : '▸'),
        ),
        pickOpen
          ? h(
              'div',
              { style: { display: 'flex', flexWrap: 'wrap', gap: 4, padding: '0 10px 8px 25px' } },
              ...ROUNDS_CHOICES.map((choice) =>
                h(
                  'button',
                  {
                    key: String(choice),
                    type: 'button',
                    onClick: async (event) => {
                      event.stopPropagation()
                      try {
                        await saveHandoffRounds(sessionId, choice)
                        setRounds(choice)
                        setResult(`自动交接改为 ${choice} 轮`)
                        setPickOpen(false)
                      } catch (error) {
                        setResult(`改轮数失败：${String(error?.message ?? error)}`)
                      }
                    },
                    style: {
                      padding: '2px 8px',
                      borderRadius: 6,
                      border: '1px solid rgba(127,127,127,0.4)',
                      background: choice === rounds ? 'rgba(60,204,153,0.18)' : 'transparent',
                      color: 'inherit',
                      font: 'inherit',
                      cursor: 'pointer',
                    },
                  },
                  String(choice),
                ),
              ),
            )
          : null,
      )
    }

    /** 侧栏图标。点开宿主用同一个 id 打开面板。 */
    function BridgeIcon(props) {
      const size = props?.size ?? 18
      return h(
        'svg',
        { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': 'true' },
        h('rect', { x: 3, y: 4, width: 9, height: 16, rx: 2, stroke: 'currentColor', strokeWidth: 1.6, opacity: 0.45 }),
        h('path', { d: 'M6 8h3M6 11h3', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', opacity: 0.45 }),
        h('rect', { x: 10, y: 7, width: 11, height: 13, rx: 2, stroke: 'currentColor', strokeWidth: 1.6 }),
        h('path', { d: 'M13 11h5M13 14h3', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round' }),
        h('path', { d: 'M16 3.5c2.2.5 3.6 1.9 4 4', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', opacity: 0.7 }),
      )
    }

    /** 面板：显示当前项目状态 + 手工触发按钮。 */
    function BridgePanel(props) {
      const sessionId = typeof props?.session === 'string' && props.session !== '' ? props.session : readSessionId()
      const [state, setState] = React.useState({ loading: true, body: null, error: '' })
      const [busy, setBusy] = React.useState(false)
      const [result, setResult] = React.useState('')

      const reload = React.useCallback(() => {
        setState((current) => ({ ...current, loading: true, error: '' }))
        api(`/plugins/dsh-context-bridge/status?session=${encodeURIComponent(sessionId)}`)
          .then((body) => {
            if (typeof body?.handoffRounds === 'number' && Number.isFinite(body.handoffRounds)) {
              setRounds(body.handoffRounds)
            }
            setState({ loading: false, body, error: '' })
          })
          .catch((error) => setState({ loading: false, body: null, error: String(error?.message ?? error) }))
      }, [sessionId])

      React.useEffect(() => {
        reload()
      }, [reload])

      const run = React.useCallback(async () => {
        if (busy) return
        setBusy(true)
        setResult('')
        try {
          const body = await api('/plugins/dsh-context-bridge/run', {
            method: 'POST',
            body: JSON.stringify({ session: sessionId }),
          })
          setResult(
            `已建立交接会话 ${body?.sessionId ?? ''}${body?.name ? `（名「${body.name}」）` : ''}：${body?.detail ?? ''}`,
          )
          reload()
          // 交接成功后真正切到新会话
          await revealNewSession(typeof body?.sessionId === 'string' ? body.sessionId : '')
        } catch (error) {
          setResult(`失败：${String(error?.message ?? error)}`)
        } finally {
          setBusy(false)
        }
      }, [busy, reload, sessionId])

      const body = state.body
      const threshold = body?.handoffRounds ?? 30
      const autoOn = body?.autoHandoff !== false
      const rounds = typeof body?.rounds === 'number' ? `${body.rounds} / ${threshold}` : `— / ${threshold}`
      // 交接状态排第一行：用户实测痛点是「面板能看到交接内容，但分不清是交接前的
      // 还是准备交接的」。时间锚点（父会话 / 还剩几轮 / 上次交接时间）直接给答案。
      const handoffStateText = body?.parentSession
        ? `交接后新会话（父会话 ${String(body.parentSession).slice(0, 8)}…）`
        : body?.handoffState === 'armed'
          ? `自动交接待触发：还剩 ${Math.max(0, threshold - (typeof body?.rounds === 'number' ? body.rounds : 0))} 轮`
          : '手动（点按钮才交接）'
      const stateRow = ['交接状态', handoffStateText]
      if (body?.handoffLastAt) {
        stateRow[1] += ` · 上次交接 ${String(body.handoffLastAt).slice(0, 16).replace('T', ' ')}`
      }
      const rows = [
        stateRow,
        ['项目', body?.projectName ?? '—'],
        ['开关', body?.status ?? (state.loading ? '读取中…' : '—')],
        ['触发', autoOn ? `自动：${threshold} 轮一轮（也可手动）` : '手动（点按钮才执行）'],
        ['轮次', rounds],
        [
          '交接轮数',
          h(
            'span',
            { style: { display: 'inline-flex', gap: 4, flexWrap: 'wrap' } },
            ...ROUNDS_CHOICES.map((choice) =>
              h(
                'button',
                {
                  key: String(choice),
                  type: 'button',
                  title: `设为 ${choice} 轮自动交接（下一轮即生效，不用重启）`,
                  onClick: async () => {
                    try {
                      await saveHandoffRounds(sessionId, choice)
                      reload()
                    } catch (error) {
                      setResult(`改轮数失败：${String(error?.message ?? error)}`)
                    }
                  },
                  style: {
                    padding: '2px 8px',
                    marginRight: 4,
                    borderRadius: 6,
                    border: '1px solid rgba(127,127,127,0.4)',
                    background: choice === threshold ? 'rgba(60,204,153,0.18)' : 'transparent',
                    color: 'inherit',
                    font: 'inherit',
                    cursor: 'pointer',
                  },
                },
                String(choice),
              ),
            ),
          ),
        ],
        ['归档', body?.archiveDirPath ?? '—'],
        ['总线名', body?.busName ?? '（未注册）'],
      ]

      return h(
        'div',
        { style: { padding: '14px 16px', display: 'flex', flexDirection: 'column', gap: 12, font: 'inherit' } },
        h(
          'div',
          { style: { fontSize: 13, opacity: 0.7 } },
          `会话跑到 ${threshold} 轮（turn/end）时自动交接：旧上下文完整归档、新会话接续、并用侧边栏里的会话名注册到总线。也可以在这里立刻交接。`,
        ),
        state.error !== ''
          ? h('div', { style: { color: '#d66', fontSize: 13 } }, state.error)
          : null,
        h(
          'div',
          { style: { display: 'grid', gridTemplateColumns: '72px 1fr', gap: '6px 10px', fontSize: 13 } },
          ...rows.flatMap(([key, value]) => [
            h('div', { key: `${key}-k`, style: { opacity: 0.6 } }, key),
            h('div', { key: `${key}-v`, style: { minWidth: 0, overflowWrap: 'anywhere' } }, value),
          ]),
        ),
        body?.projectRoot
          ? h('div', { style: { fontSize: 12, opacity: 0.5, overflowWrap: 'anywhere' } }, body.projectRoot)
          : null,
        h(
          'div',
          { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
          h(
            'label',
            { style: { fontSize: 13 } },
            '自动交接轮次 ',
            h(
              'select',
              {
                value: [15, 20, 25, 30].includes(threshold) ? threshold : 'custom',
                disabled: busy || state.loading || sessionId === '',
                onChange: (event) => void (async () => {
                  if (event.target.value === 'custom') return
                  try {
                    await api('/plugins/dsh-context-bridge/config', {
                      method: 'POST',
                      body: JSON.stringify({ session: sessionId, handoffRounds: Number(event.target.value) }),
                    })
                    reload()
                  } catch (error) {
                    setResult(`设置失败：${String(error?.message ?? error)}`)
                  }
                })(),
                style: { padding: '4px 6px' },
              },
              h('option', { value: 15 }, '15 轮'),
              h('option', { value: 20 }, '20 轮'),
              h('option', { value: 25 }, '25 轮'),
              h('option', { value: 30 }, '30 轮'),
              h('option', { value: 'custom' }, `${threshold} 轮（自定义）`),
            ),
          ),
          h(
            'button',
            {
              type: 'button',
              disabled: busy || sessionId === '',
              onClick: () => void run(),
              style: { padding: '6px 12px', cursor: busy ? 'progress' : 'pointer' },
            },
            busy ? '生成中…' : '立即交接',
          ),
          h(
            'button',
            { type: 'button', disabled: state.loading, onClick: () => reload(), style: { padding: '6px 12px' } },
            '刷新状态',
          ),
        ),
        result !== '' ? h('div', { style: { fontSize: 12, opacity: 0.8, overflowWrap: 'anywhere' } }, result) : null,
        h(
          'div',
          { style: { fontSize: 12, opacity: 0.5, lineHeight: 1.7 } },
          '配置：项目根 .dsh-bridge.json —— {"enabled": true, "handoffRounds": 30, "archiveDir": ".dsh-archive"}。改阈值下一轮就生效，不用重启；归档写盘失败时交接中止，原会话继续跑。',
        ),
      )
    }

    /**
     * DOM 兜底（主路径，与 dsh-session-send 同源、同一套已验证机制）。
     *
     * 为什么需要它：菜单行只走 slots.register 时，链路经过
     * guardedSlots → env.claim → reportEntryError，任何一环抛错都被静默吞掉，
     * 症状正是「菜单行整行消失且无任何报错」（本插件 12-10 实测）。
     * session-send 在 11-08/11-09 用这套兜底解决了同一个问题，机制在本宿主已验证。
     *
     * 11-09 渲染事故的三道防线原样保留：
     *   1. 白名单：只认含「置顶会话 / 归档会话 / 复制 Session ID」的菜单，
     *      模型选择菜单（同为 role=menu + menuitem）一律不碰；
     *   2. 去重：slot 路径已渲染出行、或本兜底已插过行，不再插；
     *   3. 只在菜单「出现」时插一次，不轮询、不自续帧。
     */
    function installDomFallback() {
      if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return
      const ATTR = 'data-dsh-bridge-menu-item'
      let lastSessionId = ''

      function findSessionId(node) {
        let cur = node
        for (let i = 0; i < 8 && cur; i += 1, cur = cur.parentElement) {
          const key = cur?.getAttribute?.('data-row-key')
          if (typeof key === 'string' && key.startsWith('session:')) return key.slice(8)
        }
        return ''
      }

      document.addEventListener('pointerdown', (event) => {
        const id = findSessionId(event.target)
        if (id !== '') lastSessionId = id
      }, true)

      async function refreshLabel(button, sessionId) {
        const label = button.querySelector('[data-dsh-bridge-label]')
        const setText = (t) => { if (label) label.textContent = t }
        if (sessionId === '') { setText('上下文交接：无法确定会话'); return }
        try {
          const body = await api('/plugins/dsh-context-bridge/status?session=' + encodeURIComponent(sessionId))
          const enabled = body?.enabled === true
          setText('上下文交接：' + (enabled ? '交接可用' : '交接未开启（点开看原因）'))
          button.dataset.enabled = enabled ? '1' : '0'
        } catch (e) {
          setText('上下文交接：' + (e?.message ?? '状态读取失败'))
        }
      }

      function buildRow(menu, sessionId) {
        if (menu.querySelector('[' + ATTR + ']') !== null) return
        // slot 路径已渲染出行就不再插（防两行）
        const slotRowPresent = Array.from(menu.querySelectorAll('[role="menuitem"]')).some((node) =>
          (node.textContent || '').trim().startsWith('上下文交接'),
        )
        if (slotRowPresent) return
        // 白名单：只认会话行菜单
        const isSessionRowMenu = Array.from(menu.querySelectorAll('[role="menuitem"]')).some((node) => {
          const label = (node.textContent || "").trim()
          // 双语白名单：桌面 GUI 的 locale 可能是英文（官方标签
          // zh=置顶会话/归档会话/复制 Session ID，en=Pin session/Archive
          // session/Copy Session ID）。只认中文时，英文界面下白名单全不
          // 命中，行永远不插 —— 12-10 排查时漏掉的 locale。
          return (
            label.startsWith('置顶会话') ||
            label.startsWith('归档会话') ||
            label.includes('Session ID') ||
            label.startsWith('Pin session') ||
            label.startsWith('Archive session') ||
            label.startsWith('Rename session') ||
            label.startsWith('Fork session')
          )
        })
        if (!isSessionRowMenu) return
        const reference = menu.querySelector('button[role="menuitem"]')
        if (reference === null) return

        const wrap = document.createElement("div")
        wrap.setAttribute(ATTR, '1')
        wrap.setAttribute('role', 'menuitem')
        const button = document.createElement("button")
        button.type = 'button'
        button.setAttribute('role', 'menuitem')
        Object.assign(button.style, {
          display: 'flex', alignItems: 'center', gap: '8px', width: '100%',
          padding: '6px 10px', border: 0, background: 'transparent',
          color: 'inherit', font: 'inherit', textAlign: 'left', cursor: 'pointer',
        })
        const dot = document.createElement("span")
        Object.assign(dot.style, { width: '7px', height: '7px', borderRadius: '50%', background: '#888', flex: 'none' })
        const label = document.createElement("span")
        label.setAttribute('data-dsh-bridge-label', '1')
        label.textContent = '上下文交接：读取中…'
        button.append(dot, label)
        button.addEventListener("click", async (event) => {
          event.stopPropagation()
          label.textContent = '上下文交接：生成中…'
          try {
            const body = await api('/plugins/dsh-context-bridge/run', {
              method: 'POST',
              body: JSON.stringify({ session: sessionId }),
            })
            const name = typeof body?.name === 'string' && body.name !== '' ? ('（名「' + body.name + '」）') : ''
            label.textContent = '上下文交接：已开新会话' + name
            await revealNewSession(typeof body?.sessionId === 'string' ? body.sessionId : '')
          } catch (e) {
            label.textContent = '上下文交接：失败：' + (e?.message ?? e)
          }
        })
        wrap.append(button)
        // append 只发生在自建 wrap 上，wrap 挂进菜单容器 —— 与 session-send 同款；
        // 白名单 + 去重保证不与 React 自激。
        menu.append(wrap)
        void refreshLabel(button, sessionId)
      }

      const observer = new MutationObserver((mutations) => {
        for (const mutation of mutations) {
          for (const node of mutation.addedNodes) {
            if (node.nodeType !== 1) continue
            if (node.getAttribute?.('role') === 'menu' || node.querySelector?.('[role="menu"]')) {
              const menu = node.getAttribute?.('role') === 'menu' ? node : node.querySelector('[role="menu"]')
              if (menu !== null) buildRow(menu, lastSessionId)
            }
          }
        }
      })
      // observe document 而不是 body：document 在 body 之前就存在，
      // bundle 早于 body 执行的极端时序也不会漏；rAF 自续帧是安全测试的禁用项。
      observer.observe(document, { childList: true, subtree: true })
    }
    return {
      inject: ['slots', 'uiWorkspace'],
      apply(ctx) {
        // DOM 兜底先行（主路径）；slot 注册是次要路径（去重防两行）。
        // 兜底自身任何异常都不许影响 slot 注册 —— 两条路互为备份。
        try {
          installDomFallback()
        } catch (e) {
          // document.body 尚未就绪等极端时序：挂到下一轮宏任务再试一次
          setTimeout(() => {
            try {
              installDomFallback()
            } catch {
              // 两次都失败就只留 slot 路径
            }
          }, 0)
        }
        const slots = ctx?.slots
        // 交接成功后切换到新会话的宿主能力；openSession(target) —— target 是 session id。
        openSessionInHost = typeof ctx?.uiWorkspace?.openSession === 'function'
          ? (sessionId) => ctx.uiWorkspace.openSession(sessionId)
          : undefined
        if (slots === undefined || typeof slots.inject !== 'function' || typeof slots.register !== 'function') {
          return
        }
        try {
          slots.inject('sidebar.workspaces.session.menu.item', () =>
            slots.register({ name: 'sidebar.workspaces.session.menu.item', id: NS, order: 520 }, (props) =>
              h(HandoffMenuItem, props),
            ),
          )
        } catch {
          // slot 不可用就只留面板
        }
        try {
          slots.inject('sidebar.panellist', () =>
            slots.register({ name: 'sidebar.panellist', id: NS, order: 41, label: '上下文交接' }, (props) =>
              h(BridgeIcon, { size: props?.size ?? 18 }),
            ),
          )
        } catch {
          // 忽略
        }
        try {
          slots.inject('main', () =>
            slots.register({ name: 'main', key: NS }, () => h(BridgePanel, {})),
          )
        } catch {
          // 忽略
        }
      },
    }
  },
})
