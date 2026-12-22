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

import { createHash } from "node:crypto"
import { API, DAILY_CHECKIN_ACTION } from "./context.mjs"
import { request, DesignError, isSignInError as httpIsSignInError } from "./http.mjs"

/** O4 不编造数据：只认有限 number 与非空白数字串；null/bool/数组/空白串一律 null。
 *  Number("   ")=0、Number(true)=1、Number([])=0、Number([5])=5 都会把病态形状伪装成
 *  合法余额/到期数，经 usageHook 显示「剩余 0 堆豆」「N 个今天到期」误导用户（audit-141）。 */
function numOrNull(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : null
  if (typeof value !== "string" || !value.trim()) return null
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

// 分层 TTL（audit-24 D16/O4）：卡片刷新只新鲜读余额，任务/到期/流水按调用方给的 cacheMs 缓存；
// 领取/签到等写动作后由 invalidateReadCaches 清掉，保证下一次卡片读到新状态。
const READ_CACHE_MAX = 32
const readCache = new Map()

function readFingerprint(credential) {
  const cookie = String(credential?.cookie ?? "")
  return cookie ? createHash("sha256").update(cookie).digest("hex").slice(0, 16) : ""
}

async function cachedRead(credential, endpoint, cacheMs, loader) {
  if (!(cacheMs > 0)) return loader()
  const key = `${readFingerprint(credential)}:${endpoint}`
  const hit = readCache.get(key)
  if (hit && Date.now() - hit.at < cacheMs) return hit.value
  const value = await loader()
  if (readCache.has(key)) readCache.delete(key)
  readCache.set(key, { at: Date.now(), value })
  while (readCache.size > READ_CACHE_MAX) readCache.delete(readCache.keys().next().value)
  return value
}

export function invalidateReadCaches(credential) {
  const prefix = `${readFingerprint(credential)}:`
  for (const key of [...readCache.keys()]) if (key.startsWith(prefix)) readCache.delete(key)
}

export function normalizeTask(task) {
  return {
    actionType: String(task?.code ?? task?.actionType ?? ""),
    name: String(task?.name ?? ""),
    taskType: String(task?.taskType ?? ""),
    reward: numOrNull(task?.rewardCount) ?? numOrNull(task?.reward) ?? 0,
    totalTimes: task?.totalTimes ?? null,
    finishedTimes: task?.finishedTimes ?? null,
    state: String(task?.state ?? ""),
    finished: String(task?.state ?? "") === "FINISHED",
  }
}

export async function readTasks(credential, { signal, cacheMs = 0 } = {}) {
  return cachedRead(credential, API.tasks, cacheMs, async () => {
    const list = await request(credential, API.tasks, { signal })
    return (Array.isArray(list) ? list : []).map(normalizeTask)
  })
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
    // O4 同口径：Number(true)=1 会把 bool 伪装成「+1 堆豆」记进签到/领取卡片（audit-145 轮主会话）
    pointCount: numOrNull(result?.pointCount) ?? 0,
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
  // 上游没给 amount 时返回 null，不伪装成 0（卡片会显示「余额未知」而非「剩余 0」）。
  return {
    amount: numOrNull(balance?.amount),
    coinAmount: numOrNull(balance?.coinAmount),
    pointAccountId: balance?.pointAccountId ?? null,
    userId: balance?.userId ?? null,
    teamId: String(balance?.teamId ?? ""),
  }
}

export async function readExpiring(credential, { signal, cacheMs = 0 } = {}) {
  return cachedRead(credential, API.expiring, cacheMs, async () => {
    const data = await request(credential, API.expiring, { signal })
    return {
      pointCount: numOrNull(data?.pointCount),
      coinCount: numOrNull(data?.coinCount),
    }
  })
}

export async function readRecent(credential, { signal, cacheMs = 0 } = {}) {
  return cachedRead(credential, API.recentPoint, cacheMs, async () => {
    const data = await request(credential, API.recentPoint, { signal })
    return {
      pointCount: numOrNull(data?.pointCount),
      pointExpireDate: data?.pointExpireDate ?? null,
      coinCount: numOrNull(data?.coinCount),
      coinExpireDate: data?.coinExpireDate ?? null,
    }
  })
}

export async function readRecords(credential, { pageNo = 1, pageSize = 20, signal, cacheMs = 0 } = {}) {
  return cachedRead(credential, `records:${pageNo}:${pageSize}`, cacheMs, async () => {
    const data = await readRecordsFirstAvailable(credential, { pageNo, pageSize, signal })
    const list = Array.isArray(data?.list) ? data.list : Array.isArray(data) ? data : []
    return list.map((item) => ({
    // 旧端点用有符号 count（负数=消费）；新端点/生成记录只给正数 costPoint，
    // 统一成负 count 交给 spendSummary，正数发放不在此列。
    costPoint: numOrNull(item?.costPoint) ?? 0,
    count: numOrNull(item?.count) ?? (numOrNull(item?.costPoint) != null ? -Math.abs(numOrNull(item.costPoint)) : 0),
    actionType: String(item?.actionType ?? ""),
    desc: String(item?.actionTypeDesc ?? item?.model ?? ""),
    model: item?.model ?? null,
    createdAt: item?.gmtCreate ?? item?.createdAt ?? item?.createTime ?? null,
    // 站点真实字段是 gmtExpiredlid（历史拼写）；兼容 gmtExpired/gmtExpire 防上游改名后到期日恒 null
    expiresAt: item?.gmtExpiredlid ?? item?.gmtExpired ?? item?.gmtExpire ?? null,
    }))
  })
}

/** listPointRecord 在部分账号上被站点下线；queryPointRecords 是当前页面使用的新端点。
 *  逐个试、只吞「接口不存在」，登录失效/限流/网络错误继续上抛，不把失败伪装成空流水。 */
// 端点记忆：哪个端点在这个账号上可用就记住，下次直接用；404 的端点 10 分钟内不再试（audit-24 D9）。
const RECORDS_ENDPOINT_TTL_MS = 10 * 60_000
const recordsEndpoint = new Map()

function recordsKey(credential) {
  const cookie = String(credential?.cookie ?? "")
  return cookie ? createHash("sha256").update(cookie).digest("hex").slice(0, 16) : ""
}

async function readRecordsFirstAvailable(credential, options) {
  const key = recordsKey(credential)
  const remembered = recordsEndpoint.get(key)
  const paths = [API.recordsV2, API.records]
  const fresh = remembered && Date.now() - remembered.at < RECORDS_ENDPOINT_TTL_MS ? remembered : null
  const ordered = fresh?.path
    ? [fresh.path, ...paths.filter((path) => path !== fresh.path)]
    : fresh?.missing
      ? [...paths.filter((path) => path !== fresh.missing), fresh.missing]
      : paths
  const errors = []
  for (const path of ordered) {
    try {
      const data = await request(credential, path, { method: "POST", body: { pageNo: options.pageNo, pageSize: options.pageSize }, signal: options.signal, retries: 0 })
      recordsEndpoint.set(key, { path, at: Date.now() })
      return data
    } catch (error) {
      const code = String(error?.code ?? "")
      const status = Number(error?.status ?? 0)
      if (isSignInError(error) || code === "ABORTED" || code === "QUOTA_LIMIT" || status === 429) throw error
      // 记住「这个端点不存在」，短期内把它排到最后，不重复撞 404。
      if (status === 404) recordsEndpoint.set(key, { missing: path, at: Date.now() })
      errors.push(error)
    }
  }
  const error = new Error("堆友堆豆流水接口不可用")
  error.cause = errors
  throw error
}

function isSignInError(error) {
  return httpIsSignInError(error) || String(error?.code ?? "") === "SIGN_IN_REQUIRED" || Number(error?.status ?? 0) === 401
}

export async function readUser(credential, { signal, timeoutMs, retries } = {}) {
  return request(credential, API.user, { signal, ...(timeoutMs != null ? { timeoutMs } : {}), ...(retries != null ? { retries } : {}) })
}
