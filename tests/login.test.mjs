import test from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"

import { accountIdOf, cookieOf, csrfOf, readCredential } from "../src/credential.mjs"
import { browserCandidates, browserLogin, loginTimeoutMs } from "../src/browser-login.mjs"
import { apiIdOf, MEDIA_MODELS } from "../src/models.mjs"
import { verifyCookie } from "../src/auth.mjs"

test("accountIdOf 优先站点 userId，多账号不会撞成同一个 id", () => {
  assert.equal(accountIdOf({ userId: "WFuLAn52LD", username: "风化的钛杯梦想豆" }, "sid=a"), "WFuLAn52LD")
  assert.equal(accountIdOf({ username: "甲" }, "sid=a"), "甲")
  // 兜底必须是哈希指纹：拿 Cookie 片段当 id 等于把凭据抄进账号名/日志
  const finger = accountIdOf({}, "DUIYOU_UID=u-1; sid=a")
  assert.match(finger, /^cookie:[0-9a-f]{16}$/)
  assert.ok(!finger.includes("u-1"))
  assert.equal(accountIdOf({}, "DUIYOU_UID=u-1; sid=a"), finger)
  assert.equal(accountIdOf({}, "sid=a"), "cookie:" + createHash("sha256").update("sid=a").digest("hex").slice(0, 16))
  assert.notEqual(accountIdOf({}, "sid=a"), accountIdOf({}, "sid=b"))
  assert.equal(accountIdOf({}, ""), "")
})

test("cookieOf 兼容浏览器 access、API key 和带 Cookie: 前缀的粘贴", () => {
  assert.equal(cookieOf({ metadata: { cookie: "sid=1; uid=2" } }), "sid=1; uid=2")
  assert.equal(cookieOf({ key: "Cookie: sid=1; uid=2" }), "sid=1; uid=2")
  assert.equal(cookieOf({ access: "sid=1" }), "sid=1")
  assert.equal(cookieOf({ key: "Bearer abc" }), "")
  assert.equal(cookieOf({}), "")
})

test("csrfOf 从 metadata 或 Cookie 里的 XSRF-TOKEN 取", () => {
  assert.equal(csrfOf({ metadata: { csrf: "m" } }, "sid=1"), "m")
  assert.equal(csrfOf({}, "sid=1; XSRF-TOKEN=a-b-c"), "a-b-c")
  assert.equal(csrfOf({}, "sid=1"), "")
})

test("readCredential 同时给出 cookie 与 csrf", () => {
  const credential = readCredential({ metadata: { cookie: "sid=1; XSRF-TOKEN=c1" } })
  assert.equal(credential.cookie, "sid=1; XSRF-TOKEN=c1")
  assert.equal(credential.csrf, "c1")
})

test("verifyCookie：余额接口瞬时故障不判登录失败，登录态错误才失败（audit-141 P3-4）", async () => {
  const mk = (pointStatus) => async (url) => {
    const target = String(url)
    if (target.includes("/api/user/getUser")) return new Response(JSON.stringify({ success: true, data: { userId: "u1", username: "甲" } }), { status: 200, headers: { "content-type": "application/json" } })
    if (target.includes("/api/point/getPoint")) return new Response(JSON.stringify({ success: false, message: "余额接口炸了" }), { status: pointStatus, headers: { "content-type": "application/json" } })
    return new Response(JSON.stringify({ success: true, data: null }), { status: 200, headers: { "content-type": "application/json" } })
  }
  const ok500 = await verifyCookie({ cookie: "sid=1", csrf: "c" }, {}, mk(500))
  assert.equal(ok500.ok, true, "余额 500 不该把已验证的登录判失败（粘贴 Cookie 路径根本不读余额）")
  const ok401 = await verifyCookie({ cookie: "sid=1", csrf: "c" }, {}, mk(401))
  assert.equal(ok401.ok, false, "登录态 401 仍须失败")
})

test("browserCandidates 只返回真实存在的路径，DDESIGN_BROWSER 可指定", () => {
  const injected = browserCandidates({ DDESIGN_BROWSER: process.execPath, LOCALAPPDATA: "C:/nope" }, "win32")
  assert.equal(injected[0], process.execPath)
  assert.ok(injected.every((candidate) => typeof candidate === "string"))
})

test("loginTimeoutMs 默认 5 分钟，可配且封顶 15 分钟", () => {
  assert.equal(loginTimeoutMs({}), 5 * 60_000)
  assert.equal(loginTimeoutMs({ DDESIGN_LOGIN_TIMEOUT_MS: "120000" }), 120_000)
  assert.equal(loginTimeoutMs({ DDESIGN_LOGIN_TIMEOUT_MS: "99999999" }), 15 * 60_000)
  assert.equal(loginTimeoutMs({ DDESIGN_LOGIN_TIMEOUT_MS: "0" }), 5 * 60_000)
})

test("媒体模型同名不同分组仍然是不同的 id", () => {
  const ids = MEDIA_MODELS.map((model) => model.id)
  assert.equal(new Set(ids).size, ids.length)
  const v2v = MEDIA_MODELS.find((model) => model.id === "Wan3.0 (V2V)")
  const i2v = MEDIA_MODELS.find((model) => model.id === "Wan3.0 (I2V)")
  assert.ok(v2v && i2v)
  assert.equal(apiIdOf(v2v.id), apiIdOf(i2v.id))
})

test("apiIdOf 去掉宿主加的 ddesign/ 前缀，但保留 apiId 自带的斜杠", () => {
  assert.equal(apiIdOf("ddesign/qwen3.8-flash"), "qwen3.8-flash")
  assert.equal(apiIdOf("ddesign/moonshot/kimi-k2.7-code"), "moonshot/kimi-k2.7-code")
  const media = MEDIA_MODELS[0]
  assert.equal(apiIdOf(`ddesign/${media.id}`), media.apiId)
  assert.equal(apiIdOf("ddesign/03871877c5d311f08f2e00163e00a885"), "03871877c5d311f08f2e00163e00a885")
})

test("已取消的登录不再闪浏览器窗口（spawn 前就返回）", async () => {
  const result = await browserLogin({ signal: AbortSignal.abort(), environment: {} })
  assert.equal(result.type, "failed")
  assert.equal(result.error, "登录已取消")
})
