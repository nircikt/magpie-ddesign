import test from "node:test"
import assert from "node:assert/strict"

import { claimAll, claimDaily, claimTask, readTasks, readRecords, readBalance, readExpiring, readRecent, normalizeTask } from "../src/points.mjs"
import { actionHook, usageHook } from "../src/auth.mjs"

const credential = { cookie: "sid=test", csrf: "csrf-test" }

function mockFetch(handler) {
  const original = globalThis.fetch
  const calls = []
  globalThis.fetch = async (url, init) => {
    const entry = { url: String(url), method: init?.method ?? "GET", body: init?.body ? JSON.parse(init.body) : null }
    calls.push(entry)
    const payload = handler(entry)
    return {
      ok: payload.ok ?? true,
      status: payload.status ?? 200,
      text: async () => JSON.stringify(payload.body),
    }
  }
  return { calls, restore: () => { globalThis.fetch = original } }
}

function tasksPayload(list) {
  return { success: true, code: null, data: list }
}

test("readTasks 把站点的 code/state 归一化", async () => {
  const mock = mockFetch(() => ({ body: tasksPayload([
    { code: "EVERYDAY_LOGIN", name: "每日登录", taskType: "EVERYDAY", rewardCount: 80, state: "FINISHED" },
    { code: "FILL_IN_QUESTIONNAIRE", name: "填写问卷", taskType: "BASIC", rewardCount: 50, state: "UNFINISHED" },
  ]) }))
  try {
    const tasks = await readTasks(credential)
    assert.equal(tasks.length, 2)
    assert.equal(tasks[0].actionType, "EVERYDAY_LOGIN")
    assert.equal(tasks[0].finished, true)
    assert.equal(tasks[1].reward, 50)
  } finally { mock.restore() }
})

test("claimTask 只有 givePoint=true 才算发放", async () => {
  const mock = mockFetch(() => ({ body: { success: true, data: { givePoint: false, pointCount: 80 } } }))
  try {
    const result = await claimTask(credential, "EVERYDAY_LOGIN")
    assert.equal(result.granted, false)
    assert.equal(result.pointCount, 80)
    assert.equal(mock.calls[0].url.endsWith("/api/point/finishTask"), true)
    assert.deepEqual(mock.calls[0].body, { actionType: "EVERYDAY_LOGIN" })
  } finally { mock.restore() }
})

test("claimDaily 已签到时不再 POST", async () => {
  const mock = mockFetch(() => ({ body: tasksPayload([{ code: "EVERYDAY_LOGIN", name: "每日登录", taskType: "EVERYDAY", rewardCount: 80, state: "FINISHED" }]) }))
  try {
    const daily = await claimDaily(credential)
    assert.equal(daily.state, "already")
    assert.equal(mock.calls.length, 1)
  } finally { mock.restore() }
})

test("claimDaily 未签到时领一次，记 80 堆豆", async () => {
  const mock = mockFetch((call) => {
    if (call.url.endsWith("/finishTask")) return { body: { success: true, data: { givePoint: true, pointCount: 80 } } }
    return { body: tasksPayload([{ code: "EVERYDAY_LOGIN", name: "每日登录", taskType: "EVERYDAY", rewardCount: 80, state: "UNFINISHED" }]) }
  })
  try {
    const daily = await claimDaily(credential)
    assert.equal(daily.state, "claimed")
    assert.equal(daily.credit, 80)
  } finally { mock.restore() }
})

test("claimDaily 站点给 givePoint:false 时不把 pointCount 记成到账", async () => {
  const mock = mockFetch((call) => {
    if (call.url.endsWith("/finishTask")) return { body: { success: true, data: { givePoint: false, pointCount: 80 } } }
    return { body: tasksPayload([{ code: "EVERYDAY_LOGIN", name: "每日登录", taskType: "EVERYDAY", rewardCount: 80, state: "UNFINISHED" }]) }
  })
  try {
    const daily = await claimDaily(credential)
    assert.equal(daily.state, "not_granted")
    assert.equal(daily.credit, 0)
  } finally { mock.restore() }
})

test("claimAll 跳过每日任务与已完成任务，只领可领的", async () => {
  const mock = mockFetch((call) => {
    if (call.url.endsWith("/finishTask")) {
      const action = call.body.actionType
      return { body: { success: true, data: { givePoint: action === "AGENT_EXPERIENCE", pointCount: 300 } } }
    }
    return { body: tasksPayload([
      { code: "EVERYDAY_LOGIN", name: "每日登录", taskType: "EVERYDAY", rewardCount: 80, state: "FINISHED" },
      { code: "AGENT_EXPERIENCE", name: "Agent体验奖励", taskType: "BASIC", rewardCount: 300, state: "UNFINISHED" },
      { code: "REGISTER_USER", name: "首次登录", taskType: "BASIC", rewardCount: 50, state: "FINISHED" },
    ]) }
  })
  try {
    const result = await claimAll(credential)
    assert.deepEqual(result.granted, ["Agent体验奖励"])
    assert.equal(result.credit, 300)
    assert.equal(mock.calls.length, 2)
  } finally { mock.restore() }
})

test("claimAll 复用 claimDaily 的 tasks 时不重复领取每日签到", async () => {
  const claims = []
  const mock = mockFetch((call) => {
    if (call.url.endsWith("/finishTask")) {
      claims.push(call.body.actionType)
      return { body: { success: true, data: { givePoint: true, pointCount: 80 } } }
    }
    return { body: tasksPayload([{ code: "EVERYDAY_LOGIN", name: "每日登录", taskType: "EVERYDAY", rewardCount: 80, state: "UNFINISHED" }]) }
  })
  try {
    const daily = await claimDaily(credential)
    const rest = await claimAll(credential, { tasks: daily.tasks })
    assert.equal(daily.state, "claimed")
    assert.deepEqual(rest.granted, [])
    assert.deepEqual(claims, ["EVERYDAY_LOGIN"])
  } finally { mock.restore() }
})

test("单个任务失败不打断整轮", async () => {
  const mock = mockFetch((call) => {
    if (call.body?.actionType === "BAD") return { ok: false, status: 500, body: { success: true, data: {} } }
    return { body: { success: true, data: { givePoint: true, pointCount: 10 } } }
  })
  try {
    const result = await claimAll(credential, { tasks: [
      { actionType: "BAD", name: "坏任务", taskType: "BASIC", finished: false },
      { actionType: "GOOD", name: "好任务", taskType: "BASIC", finished: false },
    ] })
    assert.deepEqual(result.granted, ["好任务"])
    assert.equal(result.credit, 10)
  } finally { mock.restore() }
})

test("readBalance / readRecords 读真实形状", async () => {
  const mock = mockFetch((call) => {
    if (call.url.endsWith("/getPoint")) return { body: { success: true, data: { amount: 200, coinAmount: 0, teamId: "DUIYOU" } } }
    return { body: { success: true, data: { list: [
      { count: 80, actionType: "EVERYDAY_LOGIN", actionTypeDesc: "每日登录", gmtCreate: "2026-12-07T03:50:00.000+00:00", gmtExpiredlid: "2027-01-06T03:50:00.000+00:00" },
      { count: 5, actionType: "BASIC_1", actionTypeDesc: "基础任务", gmtCreate: "2026-12-07T04:00:00.000+00:00", gmtExpired: "2027-01-06T04:00:00.000+00:00" },
    ] } } }
  })
  try {
    const balance = await readBalance(credential)
    assert.equal(balance.amount, 200)
    assert.equal(balance.teamId, "DUIYOU")
    const records = await readRecords(credential)
    assert.equal(records[0].desc, "每日登录")
    assert.equal(records[0].expiresAt, "2027-01-06T03:50:00.000+00:00", "站点真实字段 gmtExpiredlid 必须读出到期日")
    assert.equal(records[1].expiresAt, "2027-01-06T04:00:00.000+00:00", "上游改名 gmtExpired 也要兜底读出")
  } finally { mock.restore() }
})

function usageResponse(body) {
  return { ok: true, status: 200, text: async () => JSON.stringify(body) }
}

test("usage：expiring.pointCount=0 不显示「0 个今天到期」（audit-109 P3-8）", async () => {
  const fetcher = async (url) => {
    const target = String(url)
    if (target.includes("getPoint")) return usageResponse({ success: true, data: { amount: 5, userId: "u1" } })
    if (target.includes("getExpiringBalance")) return usageResponse({ success: true, data: { pointCount: 0 } })
    if (target.includes("queryPointTaskNew")) return usageResponse({ success: true, data: [] })
    return usageResponse({ success: true, data: null })
  }
  const usage = await usageHook(fetcher)(async () => ({ metadata: { cookie: "sid=usage-zero-test", csrf: "c" } }))
  assert.equal(usage.windows.some((w) => w.name === "今日到期"), false, "0 个到期不该占一行")
  assert.equal(usage.windows[0].balance, 5)
})

test("usage：签到进行中的并发读不把旧余额缓存 60s（audit-109 P3-7）", async () => {
  let balance = 100
  const fetcher = async (url) => {
    const target = String(url)
    if (target.includes("finishTask")) {
      await new Promise((resolve) => setTimeout(resolve, 40))
      balance = 180
      return usageResponse({ success: true, data: { givePoint: true, pointCount: 80 } })
    }
    if (target.includes("getPoint")) return usageResponse({ success: true, data: { amount: balance, userId: "u1" } })
    if (target.includes("queryPointTaskNew")) return usageResponse({ success: true, data: [{ code: "EVERYDAY_LOGIN", name: "每日登录", taskType: "EVERYDAY", rewardCount: 80, state: "UNFINISHED" }] })
    if (target.includes("getExpiringBalance")) return usageResponse({ success: true, data: { pointCount: 0 } })
    return usageResponse({ success: true, data: null })
  }
  const getAuth = async () => ({ metadata: { cookie: "sid=usage-race-test", csrf: "c" } })
  const action = actionHook(fetcher)(getAuth, null, { id: "checkin" })
  await new Promise((resolve) => setTimeout(resolve, 10))
  const mid = await usageHook(fetcher)(getAuth)
  assert.equal(mid.windows[0].balance, 100, "签到进行中读到旧余额是正常的")
  const result = await action
  assert.match(result.message, /签到成功/)
  const after = await usageHook(fetcher)(getAuth)
  assert.equal(after.windows[0].balance, 180, "动作结束后必须失效缓存重读，不能沿用动作中的旧值")
})

test("上游没报 amount 时不编造 0：readBalance 给 null、卡片显示余额未知、refresh 不拼 null（O4/V3）", async () => {
  const fetcher = async (url) => {
    const target = String(url)
    if (target.includes("getPoint")) return usageResponse({ success: true, data: { userId: "u1" } })
    if (target.includes("getExpiringBalance")) return usageResponse({ success: true, data: { pointCount: 0 } })
    if (target.includes("queryPointTaskNew")) return usageResponse({ success: true, data: [] })
    return usageResponse({ success: true, data: null })
  }
  const getAuth = async () => ({ metadata: { cookie: "sid=balance-null-test", csrf: "c" } })
  const balance = await readBalance({ cookie: "sid=balance-null-test", csrf: "c", fetcher })
  assert.equal(balance.amount, null, "缺失 amount 必须是 null 而非 0")
  const usage = await usageHook(fetcher)(getAuth)
  assert.equal(usage.windows[0].balance, undefined, "未知余额不给 balance 字段")
  assert.match(usage.windows[0].display, /余额未知/, "卡片显示余额未知而非剩余 0")
  const refreshed = await actionHook(fetcher)(getAuth, null, { id: "refresh" })
  assert.match(refreshed.message, /余额未知/, "refresh 文案缺值用描述性兜底")
  assert.doesNotMatch(refreshed.message, /null|剩余 0/, "不得拼出 null 或伪造 0")
})

test("readBalance num() 严格 O4：空白串/bool/数组一律 null，不伪装成合法余额（audit-141）", async () => {
  const probe = async (amount) => {
    const fetcher = async () => usageResponse({ success: true, data: { amount, userId: "u1" } })
    const b = await readBalance({ cookie: "sid=o4-shapes", csrf: "c", fetcher })
    return b.amount
  }
  assert.equal(await probe(200), 200, "有限 number 正常")
  assert.equal(await probe("200"), 200, "数字串正常")
  assert.equal(await probe(" 200 "), 200, "两端空格的数字串正常")
  assert.equal(await probe(null), null)
  assert.equal(await probe(undefined), null)
  assert.equal(await probe(""), null)
  assert.equal(await probe("   "), null, "空白串不得 Number 成 0")
  assert.equal(await probe(true), null, "bool 不得 Number 成 1")
  assert.equal(await probe([]), null, "空数组不得 Number 成 0")
  assert.equal(await probe([200]), null, "单元素数组不得 Number 成 200")
  assert.equal(await probe("abc"), null, "非数字串 null")
  assert.equal(await probe(NaN), null, "NaN null")
  assert.equal(await probe(Infinity), null, "Infinity null")
})

test("readExpiring/readRecent 同口径 O4：bool/数组不得伪装成到期数抵达显示（audit-141）", async () => {
  const mk = (pointCount) => async (url) => {
    const t = String(url)
    if (t.includes("getExpiringBalance")) return usageResponse({ success: true, data: { pointCount } })
    if (t.includes("getPointRecentPoint")) return usageResponse({ success: true, data: { pointCount } })
    if (t.includes("getPoint")) return usageResponse({ success: true, data: { amount: 100, userId: "u1" } })
    return usageResponse({ success: true, data: null })
  }
  for (const bad of [true, [5], "   ", []]) {
    const e = await readExpiring({ cookie: "sid=exp-o4", csrf: "c", fetcher: mk(bad) })
    assert.equal(e.pointCount, null, `readExpiring ${JSON.stringify(bad)} 必须 null`)
    const r = await readRecent({ cookie: "sid=rec-o4", csrf: "c", fetcher: mk(bad) })
    assert.equal(r.pointCount, null, `readRecent ${JSON.stringify(bad)} 必须 null`)
    const usage = await usageHook(mk(bad))(async () => ({ metadata: { cookie: "sid=due-o4-" + JSON.stringify(bad), csrf: "c" } }))
    assert.equal(usage.windows.some((w) => w.name === "今日到期"), false, `病态 ${JSON.stringify(bad)} 不得显示伪造到期数`)
  }
  const ok = await readExpiring({ cookie: "sid=exp-ok", csrf: "c", fetcher: mk(5) })
  assert.equal(ok.pointCount, 5, "正常数字不受影响")
})

test("claimTask/normalizeTask/readRecords 同口径 O4：bool/数组不得伪装成发放堆豆数（第二十一轮）", async () => {
  const mk = (pointCount) => async () => usageResponse({ success: true, data: { givePoint: true, pointCount } })
  for (const bad of [true, [80], "   ", [], "abc"]) {
    const r = await claimTask({ cookie: "sid=claim-o4", csrf: "c", fetcher: mk(bad) }, "EVERYDAY_LOGIN")
    assert.equal(r.granted, true, "givePoint=true 仍算发放")
    assert.equal(r.pointCount, 0, `claimTask ${JSON.stringify(bad)} 不得伪造豆数（旧 Number(true)=1 会记「+1 堆豆」）`)
  }
  const okStr = await claimTask({ cookie: "sid=claim-ok", csrf: "c", fetcher: mk("80") }, "EVERYDAY_LOGIN")
  assert.equal(okStr.pointCount, 80, "数字串正常")
  const okNum = await claimTask({ cookie: "sid=claim-ok2", csrf: "c", fetcher: mk(80) }, "EVERYDAY_LOGIN")
  assert.equal(okNum.pointCount, 80, "数字正常")
  assert.equal(normalizeTask({ code: "X", rewardCount: "abc" }).reward, 0, "非数字串不得产 NaN")
  assert.equal(normalizeTask({ code: "X", rewardCount: true }).reward, 0, "bool 不得成 1")
  assert.equal(normalizeTask({ code: "X", rewardCount: true, reward: 50 }).reward, 50, "rewardCount 病态时回退 reward")
  assert.equal(normalizeTask({ code: "X", rewardCount: 80 }).reward, 80, "正常奖励不受影响")
  const rec = await readRecords({ cookie: "sid=rec-count", csrf: "c", fetcher: async () => usageResponse({ success: true, data: { list: [{ count: true }, { count: "12" }, { count: 7 }] } }) })
  assert.deepEqual(rec.map((r) => r.count), [0, 12, 7], "流水 count 同口径：bool→0、数字串/数字正常")
})

test("planOf 无团队信息时显示未知，不编造团队版（audit-145 P3-9）", async () => {
  const mk = (point, userBody) => async (url) => {
    const t = String(url)
    if (t.includes("getPoint")) return usageResponse({ success: true, data: point })
    if (t.includes("getUser")) return usageResponse(userBody)
    return usageResponse({ success: true, data: null })
  }
  const unknown = await usageHook(mk({ amount: 5, teamId: "" }, { success: false, message: "x" }))(async () => ({ metadata: { cookie: "sid=plan-unknown", csrf: "c" } }))
  assert.equal(unknown.plan, "未知", "teamId 空且 user 读失败时不得编造团队版")
  const personal = await usageHook(mk({ amount: 5, teamId: "DUIYOU" }, { success: false, message: "x" }))(async () => ({ metadata: { cookie: "sid=plan-personal", csrf: "c" } }))
  assert.equal(personal.plan, "个人版")
  const named = await usageHook(mk({ amount: 5, teamId: "T1" }, { success: true, data: { userId: "u1", teamName: "甲团队" } }))(async () => ({ metadata: { cookie: "sid=plan-named", csrf: "c" } }))
  assert.equal(named.plan, "甲团队", "有 teamName 时优先用")
})
