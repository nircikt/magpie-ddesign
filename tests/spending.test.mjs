import test from "node:test"
import assert from "node:assert/strict"

import { actionHook, usageHook } from "../src/auth.mjs"
import { readRecords } from "../src/points.mjs"

function jsonBody(body) {
  return { ok: true, status: 200, text: async () => JSON.stringify(body) }
}

function authOf(cookie) {
  return async () => ({ metadata: { cookie, csrf: "c" } })
}

test("readRecords tries current endpoint before legacy listPointRecord", async () => {
  const calls = []
  const fetcher = async (url, init) => {
    const target = String(url)
    calls.push(target)
    if (target.includes("queryPointRecords")) return jsonBody({ success: false, code: "NOT_FOUND", message: "接口不存在" })
    assert.match(target, /listPointRecord$/, "second attempt must use the legacy endpoint")
    return jsonBody({ success: true, data: { list: [{ count: -8, actionTypeDesc: "AI 生成", gmtCreate: new Date().toISOString() }] } })
  }
  const records = await readRecords({ cookie: "sid=records-fallback", csrf: "c", fetcher })
  assert.equal(records[0].count, -8)
  assert.equal(calls.length, 2)
  assert.match(calls[0], /queryPointRecords$/)
})

test("usage card shows today spend and 30-day spend, excluding sign-in rewards", async () => {
  const now = new Date()
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 12).toISOString()
  const yesterday = new Date(now.getTime() - 24 * 3600_000).toISOString()
  const fetcher = async (url) => {
    const target = String(url)
    if (target.includes("getPoint")) return jsonBody({ success: true, data: { amount: 200, userId: "u" } })
    if (target.includes("getExpiringBalance")) return jsonBody({ success: true, data: { pointCount: 0 } })
    if (target.includes("queryPointTaskNew")) return jsonBody({ success: true, data: [] })
    if (target.includes("queryPointRecords")) return jsonBody({ success: true, data: { list: [
      { count: 80, actionTypeDesc: "每日登录", gmtCreate: today },
      { count: -12, actionTypeDesc: "图片生成", gmtCreate: today },
      { count: -8, actionTypeDesc: "视频生成", gmtCreate: yesterday },
    ] } })
    return jsonBody({ success: true, data: null })
  }
  const usage = await usageHook(fetcher)(authOf("sid=spend-usage"))
  const window = usage.windows.find((w) => w.name === "积分消耗")
  assert.ok(window, "spending window present")
  assert.match(window.display, /今日已花 12 堆豆/)
  assert.match(window.display, /近 30 天已花 20 堆豆/)
  assert.equal(usage.spending.todaySpend, 12)
  assert.equal(usage.spending.windowSpend, 20)
  assert.ok(usage.actions.some((a) => a.id === "spend"), "spend action present")
})

test("spend action returns a recent spend breakdown", async () => {
  const now = new Date()
  const fetcher = async (url) => {
    const target = String(url)
    if (target.includes("queryPointRecords")) return jsonBody({ success: true, data: { list: [
      { count: -10, model: "Qwen-Image 2.0 (I2I)", gmtCreate: now.toISOString() },
      { count: 80, actionTypeDesc: "每日登录", gmtCreate: now.toISOString() },
    ] } })
    return jsonBody({ success: true, data: null })
  }
  const result = await actionHook(fetcher)(authOf("sid=spend-action"), null, { id: "spend" })
  assert.match(result.message, /今日已花 10 堆豆/)
  assert.equal(result.recent.length, 1)
  assert.match(result.recent[0], /Qwen-Image 2\.0.*-10/)
  assert.equal(result.spending.windowSpend, 10)
})
