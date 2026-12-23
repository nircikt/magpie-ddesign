// 用量卡片 / 卡片动作 / 每日签到（audit-24 D22/O10 从 auth.mjs 拆出）。
// 口径：堆豆是钱包余额，站点没有总额度；过期扣除不算「已花」；同账号并发刷新与领取各合并为一次上游请求。

import { createHash } from "node:crypto"
import { ACTIVITY_URL } from "./context.mjs"
import { readCredential } from "./credential.mjs"
import { isSignInError } from "./http.mjs"
import { claimAll, claimDaily, invalidateReadCaches, readBalance, readExpiring, readRecent, readRecords, readTasks, readUser } from "./points.mjs"
import { cookieKeyOf, cacheSet } from "./media.mjs"
import { withFetcher } from "./fetch-impl.mjs"

function planOf(teamId, user) {
  const team = String(teamId || user?.teamId || "")
  if (team === "DUIYOU") return "个人版"
  if (user?.teamName) return String(user.teamName)
  if (team) return team
  // 无任何团队信息时不编造「团队版」（V3 描述性兜底，audit-145 P3-9）
  return "未知"
}

const USAGE_OK_TTL_MS = 60_000
const USAGE_FAIL_TTL_MS = 5_000
const usageCache = new Map()
// 卡片刷新/动作后刷新/宿主轮询会并发打同一账号：单飞合并，避免 6 端点 ×N 倍请求（audit-24 D24）。
const usageInflight = new Map()
const SPEND_WINDOW_DAYS = 30
const CARD_READ_TTL_MS = 5 * 60_000

function localDateKey(date = new Date()) {
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, "0")
  const day = String(date.getDate()).padStart(2, "0")
  return `${year}-${month}-${day}`
}

function recordTime(record) {
  const value = Date.parse(String(record?.createdAt ?? ""))
  return Number.isFinite(value) ? value : null
}

/** 流水里的正数是发放，负数是消费；只展示花钱，不把签到/任务奖励算成「已用」。
 *  过期扣减（POINT_EXPIRE_DEDUCT / desc 含「过期」）不是消费：算进「已花」会让用户以为
 *  今天花钱买模型，实际是没用的堆豆被清零（audit-24 D2，本账号实测每天一条 -80）。 */
const EXPIRE_ACTION = /EXPIRE|DEDUCT|过期|失效|作废/i

function spendSummary(records) {
  const today = localDateKey()
  const cutoff = Date.now() - SPEND_WINDOW_DAYS * 24 * 3600_000
  let todaySpend = 0
  let windowSpend = 0
  let expired = 0
  let lastSpend = null
  const recent = []
  for (const record of Array.isArray(records) ? records : []) {
    const count = Number(record?.count)
    const cost = Number(record?.costPoint)
    const amount = count < 0 && Number.isFinite(cost) && cost > 0 ? -cost : count
    if (!Number.isFinite(amount) || amount >= 0) continue
    const action = String(record?.actionType ?? "")
    const desc = String(record?.desc ?? "")
    // Expiry/deduction rows are not spending: tracked separately and excluded from the spent totals.
    if (EXPIRE_ACTION.test(action) || EXPIRE_ACTION.test(desc)) {
      const expireTime = recordTime(record)
      if (expireTime != null && expireTime >= cutoff) expired += Math.abs(amount)
      continue
    }
    const time = recordTime(record)
    if (time != null && time < cutoff) continue
    const spent = Math.abs(amount)
    windowSpend += spent
    if (time != null && localDateKey(new Date(time)) === today) todaySpend += spent
    // 「最近扣豆」= 窗口内最近一笔真实消费（不再限 5 分钟内，否则隔天看卡片永远是「无」，audit-24 O4）。
    if (time != null && (lastSpend == null || time > lastSpend.at)) {
      lastSpend = { at: time, amount: spent, desc: desc || String(record?.model ?? ""), unit: "堆豆" }
    }
    if (recent.length < 10) recent.push(record)
  }
  return { todaySpend, windowSpend, expired, lastSpend, recent, windowDays: SPEND_WINDOW_DAYS }
}

function usageCacheKey(credential) {
  // 全 cookie 指纹：尾 32 字符相同的两个账号不能串余额（accountIdOf 同款做法）。
  const cookie = String(credential?.cookie ?? "")
  return cookie ? createHash("sha256").update(cookie).digest("hex").slice(0, 16) : ""
}

function invalidateUsage(credential) {
  const key = usageCacheKey(credential)
  if (key) usageCache.delete(key)
  invalidateReadCaches(credential)
}

// 宿主自动签到与用户点按钮可能同时触发：同账号合并成一次领取，避免重复 POST（audit-24 D24）。
// 领取是写操作，共享 promise 不带调用方 signal：取消只影响等待方，不把已发出的领取判失败。
const claimInflight = new Map()
function claimDailyOnce(credential) {
  const key = cookieKeyOf(credential)
  if (claimInflight.has(key)) return claimInflight.get(key)
  const promise = claimDaily(credential).finally(() => { claimInflight.delete(key) })
  claimInflight.set(key, promise)
  return promise
}

export function usageHook(fetcher = null) {
  return async (getAuth) => {
    const credential = withFetcher(readCredential(await getAuth()), fetcher)
    if (!credential.cookie) return { error: "未登录堆友" }
    const cacheKey = usageCacheKey(credential)
    const hit = usageCache.get(cacheKey)
    if (hit && Date.now() - hit.at < (hit.ok ? USAGE_OK_TTL_MS : USAGE_FAIL_TTL_MS)) return hit.value
    if (usageInflight.has(cacheKey)) return usageInflight.get(cacheKey).promise
    const entry = { promise: null }
    entry.promise = (async () => {
    try {
      const [balance, user, tasks, expiring, recent, records] = await Promise.all([
        readBalance(credential),
        readUser(credential).catch(() => null),
        // 分层 TTL（D16）：余额/账号每次新鲜读；任务/到期/流水 5 分钟缓存，写动作后由 invalidateUsage 清空。
        readTasks(credential, { cacheMs: CARD_READ_TTL_MS }).catch(() => null),
        readExpiring(credential, { cacheMs: CARD_READ_TTL_MS }).catch(() => null),
        readRecent(credential, { cacheMs: CARD_READ_TTL_MS }).catch(() => null),
        readRecords(credential, { pageSize: 100, cacheMs: CARD_READ_TTL_MS }).catch(() => null),
      ])
      // 过期时间已经过去的不能再算「今天到期」（差值是负数，直接比 <24h 会恒真）
      const expireAt = recent?.pointExpireDate ? Date.parse(recent.pointExpireDate) : NaN
      const dueSoon = Number.isFinite(expireAt) && expireAt > Date.now() && expireAt - Date.now() < 24 * 3600_000 ? recent.pointCount ?? null : null
      const dueToday = expiring?.pointCount ?? dueSoon
      const spend = spendSummary(records)
      // 堆豆是钱包余额，站点没有"总额度"：只给 display/balance，
      // 连 amount 也不给——宿主见到 amount 没 limit 时会自己推算 used，反而算出"已用尽"。
      const windows = [
        // 上游没报余额时不编造 0：显示「余额未知」且不给 balance 字段（O4/V3）。
        balance.amount != null
          ? {
              name: "堆豆",
              balance: balance.amount,
              unit: "堆豆",
              display: `剩余 ${balance.amount} 堆豆 · 钱包余额`,
              detail: "堆豆钱包余额；上游场景通道额度独立，不等同于本站余额",
              aside: true,
            }
          : { name: "堆豆", display: "钱包余额未知（站点未返回）", aside: true },
        ...(records ? [{
          name: "积分消耗",
          display: `今日已花 ${spend.todaySpend} 堆豆 · 近 ${spend.windowDays} 天已花 ${spend.windowSpend} 堆豆`,
          detail: spend.lastSpend ? `最近：${spend.lastSpend.desc || "消耗"} -${spend.lastSpend.amount} 堆豆` : `最近 ${spend.windowDays} 天没有扣豆记录`,
          aside: true,
        }] : []),
        ...(spend.expired > 0 ? [{ name: "过期扣除", display: `近 ${spend.windowDays} 天过期 ${spend.expired} 堆豆（不计入已花）`, aside: true }] : []),
        ...(dueToday != null && dueToday > 0 ? [{ name: "今日到期", display: `${dueToday} 堆豆`, detail: "今天 24:00 前到期", aside: true }] : []),
        ...(tasks ? [{
          name: "任务",
          display: `待完成 ${tasks.filter((task) => !task.finished && task.taskType !== "EVERYDAY").length} / ${tasks.length} 个`,
          aside: true,
        }] : []),
      ]
      const value = {
        plan: planOf(balance.teamId, user),
        user: String(user?.username || user?.nickName || balance.userId || ""),
        signIn: "kept",
        windows,
        actions: [
          { id: "checkin", label: "每日签到（80 堆豆）" },
          { id: "claim-all", label: "领取任务与签到奖励" },
          { id: "activity", label: "打开活动页" },
          { id: "spend", label: "积分明细（含刷新堆豆）" },
        ],
        ...(records ? { spending: spend } : {}),
      }
      cacheSet(usageCache, cacheKey, { at: Date.now(), ok: true, value })
      return value
    } catch (error) {
      const value = isSignInError(error)
        ? { error: "堆友登录已失效，请重新登录", signIn: "expired" }
        : { error: String(error?.message ?? error) }
      cacheSet(usageCache, cacheKey, { at: Date.now(), ok: false, value })
      return value
    } finally {
      if (usageInflight.get(cacheKey) === entry) usageInflight.delete(cacheKey)
    }
    })()
    usageInflight.set(cacheKey, entry)
    return entry.promise
  }
}

export function actionHook(fetcher = null) {
  return async (getAuth, _provider, { id, signal } = {}) => {
    const credential = withFetcher(readCredential(await getAuth()), fetcher)
    if (!credential.cookie) return { message: "未登录堆友，请先登录" }
    if (id === "activity") return { message: "活动页已打开", url: ACTIVITY_URL }
    if (id === "checkin") {
      invalidateUsage(credential)
      try {
        const daily = await claimDailyOnce(credential)
        if (daily.state === "claimed") return { message: `签到成功 +${daily.credit} 堆豆` }
        if (daily.state === "already") return { message: "今天已经签到" }
        if (daily.state === "missing") return { message: "当前没有签到活动" }
        return { message: "签到任务当前不满足领取条件，可能需要先完成站内验证或前置任务" }
      } catch (error) {
        return { message: `签到失败：${String(error?.message ?? error)}` }
      } finally {
        // 动作结束再失效一次：动作进行中并发的 usage 会把旧余额缓存 60s（audit-109 P3-7）
        invalidateUsage(credential)
      }
    }
    if (id === "refresh" || id === "quota") {
      invalidateUsage(credential)
      try {
        const [balance, expiring] = await Promise.all([readBalance(credential, { signal }), readExpiring(credential, { signal }).catch(() => null)])
        const due = expiring?.pointCount ? `，${expiring.pointCount} 堆豆今天到期` : ""
        // 缺值用描述性兜底，不拼「剩余 null/0 堆豆」（V3）
        const amountText = balance.amount != null ? `剩余 ${balance.amount} 堆豆` : "堆豆余额未知（站点未返回）"
        return { message: `${amountText}${due}` }
      } catch (error) {
        return { message: `读余额失败：${String(error?.message ?? error)}` }
      }
    }
    if (id === "spend") {
      invalidateUsage(credential)
      try {
        const [records, balance] = await Promise.all([
          readRecords(credential, { pageSize: 100, signal }),
          readBalance(credential, { signal }).catch(() => null),
        ])
        const spend = spendSummary(records)
        const recent = spend.recent.map((record) => {
          const cost = Number(record?.costPoint)
          const amount = Math.abs(Number(record?.count)) || (Number.isFinite(cost) ? Math.abs(cost) : 0)
          const desc = String(record?.desc ?? record?.model ?? "消耗")
          return `${String(record?.createdAt ?? "").slice(5, 16)} ${desc} -${amount}`
        })
        return {
          message: `今日已花 ${spend.todaySpend} 堆豆，近 ${spend.windowDays} 天已花 ${spend.windowSpend} 堆豆${balance?.amount != null ? `，剩余 ${balance.amount} 堆豆` : ""}${spend.expired > 0 ? `（另有 ${spend.expired} 堆豆过期扣除，不计入已花）` : ""}；最近扣豆：${spend.lastSpend ? `${spend.lastSpend.desc || "消耗"} -${spend.lastSpend.amount}` : "无"}`,
          recent,
          spending: spend,
        }
      } catch (error) {
        return { message: `读积分明细失败：${String(error?.message ?? error)}` }
      } finally {
        invalidateUsage(credential)
      }
    }
    if (id === "claim-all") {
      invalidateUsage(credential)
      try {
        const daily = await claimDailyOnce(credential)
        const rest = await claimAll(credential, { signal, tasks: daily.tasks })
        const credit = daily.credit + rest.credit
        const names = [...(daily.state === "claimed" ? ["每日登录"] : []), ...rest.granted]
        if (!names.length) return { message: daily.state === "already" ? "今天已经签到，任务也没有可领的" : "暂无可领取的任务" }
        return { message: `已领取：${names.join("、")} +${credit} 堆豆` }
      } catch (error) {
        return { message: `领取失败：${String(error?.message ?? error)}` }
      } finally {
        invalidateUsage(credential)
      }
    }
    return { message: `未知操作：${id || "(空)"}` }
  }
}

export function checkinHook(fetcher = null) {
  return async (getAuth) => {
    const credential = withFetcher(readCredential(await getAuth()), fetcher)
    if (!credential.cookie) return { outcome: "failed", message: "堆友未登录" }
    try {
      const daily = await claimDailyOnce(credential)
      let credit = daily.credit
      const names = []
      if (daily.state === "claimed") names.push("每日登录")
      if (daily.state === "already") {
        // 签到已做，仍把其它任务点一遍（问卷 / Agent 体验等在站内完成后可领）
        const rest = await claimAll(credential, { tasks: daily.tasks })
        credit += rest.credit
        names.push(...rest.granted)
        if (names.length) return { outcome: "claimed", credit, message: `已领取：${names.join("、")} +${credit} 堆豆` }
        return { outcome: "done", message: "今天已签到" }
      }
      if (daily.state === "missing") return { outcome: "inactive", message: "当前没有签到活动" }
      const rest = await claimAll(credential, { tasks: daily.tasks })
      credit += rest.credit
      names.push(...rest.granted)
      if (names.length) return { outcome: "claimed", credit, message: `已领取：${names.join("、")} +${credit} 堆豆` }
      // 签到没真发豆就别报 done：宿主会据此当天不再重试，用户白丢 80 堆豆。
      return { outcome: "ineligible", message: "签到任务当前不满足领取条件，可能需要先完成站内验证或前置任务" }
    } catch (error) {
      if (isSignInError(error)) return { outcome: "failed", message: "堆友登录已失效，请重新登录" }
      return { outcome: "failed", message: String(error?.message ?? error) }
    } finally {
      invalidateUsage(credential)
    }
  }
}
