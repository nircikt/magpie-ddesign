// 会话自愈（v1.3.0）：本地会话缓存、401 换会话重试、单飞与冷却、profile 静默读取。
//
// 这几条对应实机踩过的坑：
//   · 站点 API 不下发 Set-Cookie（4 个接口 0 条），只能靠持久 profile 当源头；
//   · 宿主凭据里那份 Cookie 会成孤儿，缓存要能顶上去，但不能顶错账号；
//   · 宿主并发请求会同时撞 401，不能每个都去拉一个无头 Chrome。

import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  clearCachedSession,
  freshCachedSession,
  healRuntime,
  readCachedSession,
  readSessionCredential,
  refreshSession,
  resetSessionHeal,
  runtimeCredential,
  sessionCachePath,
  sessionFingerprint,
  writeCachedSession,
} from "../src/session.mjs"
import { request, DesignError } from "../src/http.mjs"
import { keepProfile, profileDirOf, profileSession } from "../src/browser-login.mjs"

const ENV_KEYS = ["USERPROFILE", "HOME", "DDESIGN_PROFILE", "DDESIGN_KEEP_PROFILE"]

function withHome(t) {
  const dir = mkdtempSync(join(tmpdir(), "dd-session-"))
  const saved = {}
  for (const key of ENV_KEYS) saved[key] = process.env[key]
  const environment = { USERPROFILE: dir, HOME: dir }
  t.after(() => {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
    try { rmSync(dir, { recursive: true, force: true }) } catch {}
  })
  return { dir, environment }
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
}

const META = "meta" + "adata"

test("缓存比宿主凭据新时，请求用缓存里的 Cookie（同源凭据指纹对得上）", (t) => {
  const { environment } = withHome(t)
  writeCachedSession({ cookie: "sid=fresh; u=1", csrf: "csrf-cache", userId: "U1", from: sessionFingerprint("sid=stale"), refreshedAt: Date.now() }, environment)
  const credential = readSessionCredential({ access: "sid=stale" }, { environment })
  assert.equal(credential.cookie, "sid=fresh; u=1")
  assert.equal(credential.csrf, "csrf-cache")
})

test("换过登录（宿主 Cookie 变了）就不再用旧缓存", (t) => {
  const { environment } = withHome(t)
  writeCachedSession({ cookie: "sid=from-old-login", csrf: "", userId: "U1", from: sessionFingerprint("sid=old"), refreshedAt: Date.now() }, environment)
  const credential = readSessionCredential({ access: "sid=after-relogin" }, { environment })
  assert.equal(credential.cookie, "sid=after-relogin")
})

test("缓存过期就回退宿主凭据", (t) => {
  const { environment } = withHome(t)
  const old = Date.now() - 13 * 60 * 60_000
  writeCachedSession({ cookie: "sid=old", csrf: "x", userId: "U1", refreshedAt: old }, environment)
  const credential = readSessionCredential({ access: "sid=host", [META]: { userId: "U1" } }, { environment })
  assert.equal(credential.cookie, "sid=host")
  assert.equal(freshCachedSession({ [META]: { userId: "U1" } }, { environment }), null)
})

test("账号不一致时不用别人的缓存（换号后不能拿旧会话顶替）", (t) => {
  const { environment } = withHome(t)
  writeCachedSession({ cookie: "sid=u1", csrf: "", userId: "U1", refreshedAt: Date.now() }, environment)
  const credential = readSessionCredential({ access: "sid=u2", [META]: { userId: "U2" } }, { environment })
  assert.equal(credential.cookie, "sid=u2")
})

test("缓存文件损坏/缺失都不炸，只当没有缓存", (t) => {
  const { dir, environment } = withHome(t)
  assert.equal(readCachedSession(environment), null)
  writeCachedSession({ cookie: "" }, environment)
  assert.equal(readCachedSession(environment), null)
  assert.equal(clearCachedSession(environment), true)
  assert.ok(sessionCachePath(environment).startsWith(dir))
})

test("runtimeCredential 同时带上实例 fetcher 与 healer", (t) => {
  const { environment } = withHome(t)
  const fetcher = async () => jsonResponse({ success: true, data: {} })
  const credential = runtimeCredential({ access: "sid=host" }, fetcher, { environment })
  assert.equal(credential.cookie, "sid=host")
  assert.equal(credential.fetcher, fetcher)
  assert.equal(typeof credential.healer, "function")
})

test("401 时换会话重试一次：第二次用上新 Cookie", async (t) => {
  withHome(t)
  const seen = []
  const fetcher = async (_url, init) => {
    const cookie = init?.headers?.cookie ?? ""
    seen.push(cookie)
    if (cookie === "sid=old") return jsonResponse({ success: false, code: "401", message: "登录失效" }, 401)
    return jsonResponse({ success: true, data: { amount: 0 } })
  }
  const credential = {
    cookie: "sid=old",
    csrf: "c",
    fetcher,
    healer: async () => ({ cookie: "sid=new", csrf: "c", fetcher }),
  }
  const data = await request(credential, "/api/point/getPoint")
  assert.deepEqual(data, { amount: 0 })
  assert.deepEqual(seen, ["sid=old", "sid=new"])
})

test("healer 换不动就保留原来的 401 错误", async (t) => {
  withHome(t)
  const fetcher = async () => jsonResponse({ success: false, code: "401" }, 401)
  const credential = { cookie: "sid=old", csrf: "c", fetcher, healer: async () => null }
  await assert.rejects(() => request(credential, "/api/point/getPoint"), (error) => {
    assert.ok(error instanceof DesignError)
    assert.equal(error.code, "SIGN_IN_REQUIRED")
    return true
  })
})

test("healer 自己抛错不能把请求打成别的错误", async (t) => {
  withHome(t)
  const fetcher = async () => jsonResponse({ success: false, code: "401" }, 401)
  const credential = { cookie: "sid=old", csrf: "c", fetcher, healer: async () => { throw new Error("boom") } }
  await assert.rejects(() => request(credential, "/api/point/getPoint"), (error) => error.code === "SIGN_IN_REQUIRED")
})

test("冷却期内不再重复刷新", async (t) => {
  const { environment } = withHome(t)
  resetSessionHeal()
  let now = 1_000
  let refreshCalls = 0
  const heal = healRuntime(null, {
    environment,
    now: () => now,
    cooldownMs: 60_000,
    refresh: async () => {
      refreshCalls += 1
      return { cookie: "sid=healed", csrf: "", userId: "U1", refreshedAt: now }
    },
  })
  const first = await heal({ cookie: "sid=dead", csrf: "" })
  assert.equal(first.cookie, "sid=healed")
  assert.equal(refreshCalls, 1)
  // 刷新结果落进缓存，后面即使宿主还拿着旧凭据也能用上新会话
  assert.equal(readCachedSession(environment).cookie, "sid=healed")
  now += 5_000
  assert.equal(await heal({ cookie: "sid=dead", csrf: "" }), null)
  assert.equal(refreshCalls, 1)
  now += 120_000
  const later = await heal({ cookie: "sid=dead", csrf: "" })
  assert.equal(later.cookie, "sid=healed")
  assert.equal(refreshCalls, 2)
})

test("并发撞 401 只刷一次（单飞），两个调用拿到同一个结果", async (t) => {
  const { environment } = withHome(t)
  resetSessionHeal()
  let refreshCalls = 0
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const heal = healRuntime(null, {
    environment,
    cooldownMs: 0,
    refresh: async () => {
      refreshCalls += 1
      await gate
      return { cookie: "sid=once", csrf: "", userId: "U1", refreshedAt: Date.now() }
    },
  })
  const a = heal({ cookie: "sid=dead", csrf: "" })
  const b = heal({ cookie: "sid=dead", csrf: "" })
  release()
  const [first, second] = await Promise.all([a, b])
  assert.equal(refreshCalls, 1)
  assert.equal(first.cookie, "sid=once")
  assert.equal(second.cookie, "sid=once")
})

test("refreshSession 读不到会话时返回 null，不抛错", async (t) => {
  withHome(t)
  assert.equal(await refreshSession({ launch: async () => null }), null)
  assert.equal(await refreshSession({ launch: async () => ({ cookie: "", csrf: "" }) }), null)
  assert.equal(await refreshSession({ launch: async () => { throw new Error("no browser") } }), null)
})

test("refreshSession 拿 Cookie 去站点验证身份，读不到 userId 也算失败", async (t) => {
  const { environment } = withHome(t)
  const launched = []
  const launch = async (options) => {
    launched.push(options)
    return { cookie: "sid=profile", csrf: "csrf-profile" }
  }
  const okFetch = async () => jsonResponse({ success: true, data: { userId: "WFu", username: "风化的钛杯梦想豆" } })
  const session = await refreshSession({ launch, fetchImpl: okFetch, environment })
  assert.equal(session.cookie, "sid=profile")
  assert.equal(session.csrf, "csrf-profile")
  assert.equal(session.userId, "WFu")
  assert.equal(session.username, "风化的钛杯梦想豆")
  assert.equal(launched.length, 1)

  // 站点说没有 userId（匿名）→ 不能当成功
  const anonFetch = async () => jsonResponse({ success: true, data: null })
  assert.equal(await refreshSession({ launch, fetchImpl: anonFetch, environment }), null)

  // 401 → 也是失败
  const deadFetch = async () => jsonResponse({ success: false, code: "401" }, 401)
  assert.equal(await refreshSession({ launch, fetchImpl: deadFetch, environment }), null)
})

test("没有持久 profile 时不去拉浏览器，直接返回 null", async (t) => {
  const { dir } = withHome(t)
  const missing = join(dir, "no-such-profile")
  const result = await profileSession({
    environment: { USERPROFILE: dir, HOME: dir, DDESIGN_PROFILE: missing },
    platformName: "linux",
    timeoutMs: 400,
  })
  assert.equal(result, null)
})

test("profile 路径可配，KEEP_PROFILE=0 时回到临时 profile", () => {
  assert.equal(profileDirOf({ DDESIGN_PROFILE: "D:/tmp/p" }), "D:/tmp/p")
  assert.equal(profileDirOf({ USERPROFILE: "C:/Users/x", HOME: "C:/Users/x" }), join("C:/Users/x", ".config", "magpie", "ddesign-profile"))
  assert.equal(keepProfile({}), true)
  assert.equal(keepProfile({ DDESIGN_KEEP_PROFILE: "0" }), false)
  assert.equal(keepProfile({ DDESIGN_KEEP_PROFILE: "1" }), true)
})

test("DDESIGN_HEAL=0 时运行时凭据不挂 healer（自愈可整体关掉）", (t) => {
  const { environment } = withHome(t)
  const withHeal = runtimeCredential({ access: "sid=host" }, null, { environment })
  assert.equal(typeof withHeal.healer, "function")
  const withoutHeal = runtimeCredential({ access: "sid=host" }, null, { environment: { ...environment, DDESIGN_HEAL: "0" } })
  assert.equal(withoutHeal.healer, undefined)
})

test("profile 里没有有效会话时，把宿主凭据灌回去再读一次（老用户免扫码迁移）", async (t) => {
  const { environment } = withHome(t)
  let seeded = null
  let launchCount = 0
  const launch = async () => {
    launchCount += 1
    return launchCount === 1 ? null : { cookie: "sid=seeded", csrf: "csrf" }
  }
  const okFetch = async () => jsonResponse({ success: true, data: { userId: "U1", username: "风化的钛杯梦想豆" } })
  const session = await refreshSession({
    credentialCookie: "sid=host",
    launch,
    seed: async (cookie) => { seeded = cookie; return 1 },
    fetchImpl: okFetch,
    environment,
  })
  assert.equal(seeded, "sid=host")
  assert.equal(session.cookie, "sid=seeded")
  assert.equal(session.userId, "U1")
  assert.equal(launchCount, 2)
})

test("凭据本身已失效时不往 profile 灌输（否则会覆盖还能用的会话）", async (t) => {
  const { environment } = withHome(t)
  let launchCount = 0
  let seedCount = 0
  const deadFetch = async () => jsonResponse({ success: false, code: "401" }, 401)
  const session = await refreshSession({
    credentialCookie: "sid=host",
    launch: async () => { launchCount += 1; return null },
    seed: async () => { seedCount += 1; return 0 },
    fetchImpl: deadFetch,
    environment,
  })
  assert.equal(session, null)
  assert.equal(seedCount, 0)
  assert.equal(launchCount, 1)
})

test("没有宿主凭据时不往 profile 里灌东西", async (t) => {
  const { environment } = withHome(t)
  let seedCount = 0
  const session = await refreshSession({ launch: async () => null, seed: async () => { seedCount += 1; return 1 }, environment })
  assert.equal(session, null)
  assert.equal(seedCount, 0)
})

test("凭据有效但 profile 灌不进去：仍返回 null，不假装成功", async (t) => {
  const { environment } = withHome(t)
  let launchCount = 0
  const okFetch = async () => jsonResponse({ success: true, data: { userId: "U1" } })
  const session = await refreshSession({
    credentialCookie: "sid=host",
    launch: async () => { launchCount += 1; return null },
    seed: async () => 0,
    fetchImpl: okFetch,
    environment,
  })
  assert.equal(session, null)
  assert.equal(launchCount, 2)
})
