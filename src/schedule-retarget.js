/**
 * 把仍指向旧会话的活跃定时任务改绑到交接后的新会话。
 *
 * 只在交接真正完成到「新会话已接手」之后调用，而且必须在旧会话归档之前：
 * dsh-schedule 会监听 workspace/session-stop，归档成功时直接删除绑定旧会话的
 * 活跃任务；先归档再改绑就只剩已经被删掉的任务了。
 *
 * schedule 是可选宿主服务：不存在、旧版没有所需方法时安静跳过，不把交接绑死在
 * 某一个宿主版本上。真正发现旧任务却改绑失败时 pending=true，调用方应保留旧
 * 会话（不触发归档删除），让自动交接在下一轮重试。
 */

import { resolve } from './ctx-services.js'

/** Native list 的最大页大小；一页装不下时按 total 继续翻页。 */
export const SCHEDULE_PAGE_SIZE = 500
/** 同一个任务的乐观锁冲突最多重读重试几次。 */
export const MAX_REBIND_ATTEMPTS = 4

function errorText(error) {
  return error instanceof Error ? error.message : String(error)
}

function targetsSession(task, sessionId) {
  return task?.target?.kind === 'session' && task.target.sessionId === sessionId
}

/** 读取全部活跃任务，再只挑直接投递给旧会话的 session 目标。 */
async function activeSessionTasks(schedule, sessionId) {
  const found = new Map()
  let offset = 0
  let total = Number.POSITIVE_INFINITY
  while (offset < total) {
    const page = await schedule.list({ active: true, limit: SCHEDULE_PAGE_SIZE, offset })
    if (page === null || typeof page !== 'object' || !Array.isArray(page.items)) {
      throw new TypeError('schedule.list 返回了无法识别的分页结果')
    }
    for (const task of page.items) {
      if (typeof task?.id === 'string' && task.id !== '' && task.status === 'active' && targetsSession(task, sessionId)) {
        found.set(task.id, task)
      }
    }
    offset += page.items.length
    if (page.items.length === 0) break
    total = Number.isSafeInteger(page.total) && page.total >= 0 ? page.total : Number.POSITIVE_INFINITY
    if (offset >= SCHEDULE_PAGE_SIZE * 1000) {
      throw new Error('schedule.list 分页超过安全上限，停止改绑')
    }
  }
  return [...found.values()]
}

/**
 * 改绑一个任务。只提交 target，rrule / prompt / 暂停状态等全部由 native edit 原样保留；
 * expectedUpdatedAt 防止覆盖用户恰好同时进行的暂停、改时间或再次改目标。
 */
async function retargetOne(schedule, initial, { sourceSessionId, newSessionId }) {
  let current = initial
  for (let attempt = 0; attempt < MAX_REBIND_ATTEMPTS; attempt += 1) {
    const id = current?.id
    if (typeof id !== 'string' || id === '') return { outcome: 'failed', error: '任务缺少 id' }

    // 第一次用 list 刚读到的版本；冲突后必须 view 到最新版本，不能盲重试旧修订。
    if (attempt > 0) {
      let fresh
      try {
        fresh = await schedule.view({ id })
      } catch (error) {
        return { outcome: 'failed', error: `重读任务失败：${errorText(error)}` }
      }
      if (fresh?.code === 'schedule_not_found') return { outcome: 'skipped', reason: '任务已被删除' }
      if (fresh === null || typeof fresh !== 'object' || typeof fresh.code === 'string') {
        return { outcome: 'failed', error: `重读任务失败：${String(fresh?.code ?? '无返回值')}` }
      }
      current = fresh
    }

    if (current.status !== 'active') return { outcome: 'skipped', reason: `任务状态已变为 ${String(current.status)}` }
    if (!targetsSession(current, sourceSessionId)) return { outcome: 'skipped', reason: '目标已被其他操作修改' }
    if (typeof current.updatedAt !== 'string' || current.updatedAt === '') {
      return { outcome: 'failed', error: '任务缺少 updatedAt，无法安全地做条件更新' }
    }

    let revised
    try {
      revised = await schedule.edit(
        {
          id,
          patch: { target: { kind: 'session', sessionId: newSessionId } },
          expectedUpdatedAt: current.updatedAt,
        },
        newSessionId,
      )
    } catch (error) {
      return { outcome: 'failed', error: errorText(error) }
    }

    if (revised?.code === 'schedule_conflict') continue
    if (revised?.code === 'schedule_not_found') return { outcome: 'skipped', reason: '任务已被删除' }
    if (typeof revised?.code === 'string') return { outcome: 'failed', error: String(revised.code) }
    if (revised?.target?.kind === 'session' && revised.target.sessionId === newSessionId) {
      return { outcome: 'retargeted' }
    }
    return { outcome: 'failed', error: 'schedule.edit 未确认新的目标会话' }
  }
  return { outcome: 'failed', error: `连续 ${MAX_REBIND_ATTEMPTS} 次版本冲突，稍后重试` }
}

/**
 * @param {object} ctx 宿主 context
 * @param {{sourceSessionId:string, newSessionId:string}} input
 * @returns {Promise<{status:'unavailable'|'noop'|'retargeted'|'partial'|'failed', pending:boolean, matched:number, retargeted:string[], skipped:{id:string,reason:string}[], failed:{id:string|null,error:string}[], detail:string}>}
 */
export async function rebindScheduleTargets(ctx, { sourceSessionId, newSessionId }) {
  const summary = (status, fields = {}) => ({
    status,
    pending: status === 'failed' || status === 'partial',
    matched: 0,
    retargeted: [],
    skipped: [],
    failed: [],
    detail: '',
    ...fields,
  })

  const schedule = resolve(ctx, 'schedule')
  if (schedule === undefined || schedule === null || typeof schedule.list !== 'function' || typeof schedule.edit !== 'function') {
    return summary('unavailable', { detail: '宿主未提供可用的定时任务服务，跳过改绑' })
  }
  if (typeof sourceSessionId !== 'string' || sourceSessionId === '' || typeof newSessionId !== 'string' || newSessionId === '') {
    return summary('failed', { failed: [{ id: null, error: '交接会话 id 不完整' }], detail: '定时任务改绑失败：交接会话 id 不完整' })
  }
  if (sourceSessionId === newSessionId) return summary('noop', { detail: '新旧会话相同，无需改绑定时任务' })

  let candidates
  try {
    candidates = await activeSessionTasks(schedule, sourceSessionId)
  } catch (error) {
    const message = `读取定时任务失败：${errorText(error)}`
    return summary('failed', { failed: [{ id: null, error: message }], detail: `定时任务改绑失败（${message}）；旧会话暂不归档` })
  }
  if (candidates.length === 0) {
    return summary('noop', { detail: `没有指向旧会话 ${sourceSessionId} 的活跃定时任务` })
  }

  const retargeted = []
  const skipped = []
  const failed = []
  for (const task of candidates) {
    let result
    try {
      result = await retargetOne(schedule, task, { sourceSessionId, newSessionId })
    } catch (error) {
      // feature 检测与单个任务的异常隔离：一个坏任务不挡住同批其他任务的改绑。
      result = { outcome: 'failed', error: errorText(error) }
    }
    if (result.outcome === 'retargeted') retargeted.push(task.id)
    else if (result.outcome === 'skipped') skipped.push({ id: task.id, reason: result.reason })
    else failed.push({ id: task.id, error: result.error })
  }

  const status = retargeted.length > 0 ? (failed.length > 0 ? 'partial' : 'retargeted') : failed.length > 0 ? 'failed' : 'noop'
  const notes = []
  if (retargeted.length > 0) notes.push(`已将 ${retargeted.length} 个活跃定时任务从 ${sourceSessionId} 改绑到 ${newSessionId}`)
  if (skipped.length > 0) notes.push(`${skipped.length} 个任务因并发修改或失效跳过`)
  if (failed.length > 0) {
    notes.push(`${failed.length} 个任务改绑失败：${failed.map((item) => `${item.id ?? '未知任务'}（${item.error}）`).join('、')}`)
    notes.push('旧会话暂不归档，避免宿主删除尚未改绑的任务')
  }
  const detail = notes.join('；')
  const result = summary(status, { matched: candidates.length, retargeted, skipped, failed, detail })
  const logger = resolve(ctx, 'logger')
  if (retargeted.length > 0) logger?.info?.(`[dsh-context-bridge] schedule retarget: ${detail}`)
  else if (result.pending) logger?.warn?.(`[dsh-context-bridge] schedule retarget pending: ${detail}`)
  return result
}
