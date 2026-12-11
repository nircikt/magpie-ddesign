// 堆豆 / 任务 / 签到。接口都是站点自己页面在用的那几个：
//   GET  /api/point/getPoint               余额
//   GET  /api/point/queryPointTaskNew      任务（含"每日登录"）
//   POST /api/point/finishTask             领奖 { actionType }
//   POST /api/point/listPointRecord        堆豆流水
//   GET  /api/point/getExpiringBalance     即将过期
//   GET  /api/point/getPointRecentPoint    最近一笔（签到送 80 的那笔）
//
// finishTask 是幂等的：已经领过的任务返回 { givePoint:false, pointCount:N }。
// 所以"全部领取"可以放心重复点。

import { API, DAILY_CHECKIN_ACTION } from "./context.mjs"
import { request, DesignError } from "./http.mjs"

export function normalizeTask(task) {
  return {
    actionType: String(task?.code ?? task?.actionType ?? ""),
    name: String(task?.name ?? ""),
    taskType: String(task?.taskType ?? ""),
    reward: Number(task?.rewardCount ?? task?.reward ?? 0),
    totalTimes: task?.totalTimes ?? null,
    finishedTimes: task?.finishedTimes ?? null,
    state: String(task?.state ?? ""),
    finished: String(task?.state ?? "") === "FINISHED",
  }
}

export async function readTasks(credential, { signal } = {}) {
  const list = await request(credential, API.tasks, { signal })
  return (Array.isArray(list) ? list : []).map(normalizeTask)
}

export function findDailyTask(tasks) {
  return (Array.isArray(tasks) ? tasks : []).find((task) => task.actionType === DAILY_CHECKIN_ACTION) ?? null
}

/** 领一个任务。givePoint=true 才算真的发了；false 是今天已领或条件未达成。 */
export async function claimTask(credential, actionType, { signal } = {}) {
  const result = await request(credential, API.finishTask, { method: "POST", body: { actionType }, signal })
  return {
    actionType,
    granted: result?.givePoint === true,
    pointCount: Number(result?.pointCount ?? 0) || 0,
  }
}

/**
 * 每日签到：先看任务状态，已完成直接返回 already，避免无意义的 POST。
 * 站点把签到做成任务 EVERYDAY_LOGIN，领到就是 80 堆豆。
 */
export async function claimDaily(credential, { signal } = {}) {
  const tasks = await readTasks(credential, { signal })
  const task = findDailyTask(tasks)
  if (!task) return { state: "missing", tasks, credit: 0 }
  if (task.finished) return { state: "already", task, tasks, credit: 0 }
  const claimed = await claimTask(credential, DAILY_CHECKIN_ACTION, { signal })
  // 这次已经试过了：无论站点有没有发豆，都把快照里这条标成已处理。
  // 否则 checkinHook 接着跑 claimAll 会再 POST 一次同一个任务。
  if (task) task.finished = true
  return { state: claimed.granted ? "claimed" : "not_granted", task, tasks, credit: claimed.granted ? claimed.pointCount : 0 }
}

/** 这些错误不该被「单个任务失败不打断」吞掉。 */
function isFatalClaimError(error) {
  const code = String(error?.code ?? "")
  return code === "SIGN_IN_REQUIRED" || code === "NO_COOKIE" || code === "ABORTED" || code === "NETWORK" || code === "TIMEOUT" || error?.status === 401
}

/**
 * 领取全部可领任务：每日登录 + 所有未完成的基础任务。
 * 问卷/体验/认证类任务没做过时，服务端给 givePoint=false，不会多拿。
 */
export async function claimAll(credential, { signal, tasks } = {}) {
  const list = tasks ?? (await readTasks(credential, { signal }))
  const granted = []
  let credit = 0
  const daily = findDailyTask(list)
  if (daily && !daily.finished) {
    const result = await claimTask(credential, DAILY_CHECKIN_ACTION, { signal })
    if (result.granted) {
      credit += result.pointCount
      granted.push("每日登录")
    }
  }
  for (const task of list) {
    if (!task.actionType || task.actionType === DAILY_CHECKIN_ACTION) continue
    if (task.finished || task.taskType === "EVERYDAY") continue
    try {
      const result = await claimTask(credential, task.actionType, { signal })
      if (result.granted) {
        credit += result.pointCount
        granted.push(task.name || task.actionType)
      }
    } catch (error) {
      // 只吞「这个任务不可领」；登录失效/取消/网络必须上抛，
      // 否则签到会把「登录过期」报成「今天已签到」。
      if (isFatalClaimError(error)) throw error
    }
  }
  return { granted, credit }
}

export async function readBalance(credential, { signal } = {}) {
  const balance = await request(credential, API.point, { signal })
  // O4 不编造数据：上游没给 amount 时返回 null，不伪装成 0——
  // 0 会让卡片显示「剩余 0 堆豆」误导用户以为额度耗尽（audit-139 轮核实）。
  const num = (value) => {
    if (value == null || value === "") return null
    const n = Number(value)
    return Number.isFinite(n) ? n : null
  }
  return {
    amount: num(balance?.amount),
    coinAmount: num(balance?.coinAmount),
    pointAccountId: balance?.pointAccountId ?? null,
    userId: balance?.userId ?? null,
    teamId: String(balance?.teamId ?? ""),
  }
}

export async function readExpiring(credential, { signal } = {}) {
  const data = await request(credential, API.expiring, { signal })
  return {
    pointCount: data?.pointCount === null || data?.pointCount === undefined ? null : Number(data.pointCount),
    coinCount: data?.coinCount === null || data?.coinCount === undefined ? null : Number(data.coinCount),
  }
}

export async function readRecent(credential, { signal } = {}) {
  const data = await request(credential, API.recentPoint, { signal })
  return {
    pointCount: data?.pointCount == null ? null : Number(data.pointCount),
    pointExpireDate: data?.pointExpireDate ?? null,
    coinCount: data?.coinCount == null ? null : Number(data.coinCount),
    coinExpireDate: data?.coinExpireDate ?? null,
  }
}

export async function readRecords(credential, { pageNo = 1, pageSize = 20, signal } = {}) {
  const data = await request(credential, API.records, { method: "POST", body: { pageNo, pageSize }, signal })
  const list = Array.isArray(data?.list) ? data.list : Array.isArray(data) ? data : []
  return list.map((item) => ({
    count: Number(item?.count ?? 0) || 0,
    actionType: String(item?.actionType ?? ""),
    desc: String(item?.actionTypeDesc ?? ""),
    createdAt: item?.gmtCreate ?? null,
    // 站点真实字段是 gmtExpiredlid（历史拼写）；兼容 gmtExpired/gmtExpire 防上游改名后到期日恒 null
    expiresAt: item?.gmtExpiredlid ?? item?.gmtExpired ?? item?.gmtExpire ?? null,
  }))
}

export async function readUser(credential, { signal } = {}) {
  return request(credential, API.user, { signal })
}
