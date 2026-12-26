// 会话自愈：拿「上次浏览器登录留下的固定 profile」当可再生源头，401 时静默换一份新会话。
//
// 为什么不是「回写 Set-Cookie」（2026-12-26 实测，四条接口全查过）：
//   /api/user/getUser、/api/point/getPoint、/api/point/queryPointTaskNew、/api/user/getUserHomePage
//   响应里 set-cookie 都是 0 条 —— 站点根本不在 API 上下发 Cookie，客户端无从回写。
//
// 那会话为什么以前 5 小时就掉：browser-login 用的是临时 profile，登录完即删；
// 一旦宿主凭据里那份 Cookie 成孤儿，就再也没有源头能续。而持久 profile 里
//    sid 到期约一个月、tfstk 到期半年，6 小时 26 次读取值不变 —— 会话本身是稳定的。
//
// 于是三件事：
//   ① profile 持久化（browser-login 负责），登录态有源头；
//   ② 校验通过的会话落一份本地缓存（带 userId），供后续请求直接用最新的那份；
//   ③ 请求遇 401 时单飞（single-flight）+ 冷却地静默刷新一次，成功后用新 Cookie 重试。

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { createHash } from "node:crypto"
import { readCredential } from "./credential.mjs"
import { fetchWith, withFetcher } from "./fetch-impl.mjs"
import { profileSeed, profileSession } from "./browser-login.mjs"
import { readUser } from "./points.mjs"

/** 缓存信任时长：Cookie 本身能活一个月，这里只是别让一份很旧的副本长期顶替宿主凭据。 */
export const SESSION_CACHE_TTL_MS = 12 * 60 * 60_000
/** 两次自愈的最小间隔：宿主并发请求会同时撞 401，不能每个都去拉一个 Chrome。 */
export const HEAL_COOLDOWN_MS = 60_000

export function configDirOf(environment = process.env) {
  const home = environment?.USERPROFILE || environment?.HOME || "."
  return join(home, ".config", "magpie")
}

export function sessionCachePath(environment = process.env) {
  return join(configDirOf(environment), "ddesign-session.json")
}

/** Cookie 指纹（只用于「这份缓存是不是从当前这把凭据换来的」，不可逆、不落值）。 */
export function sessionFingerprint(cookie) {
  const text = String(cookie ?? "")
  if (!text) return ""
  return createHash("sha256").update(text).digest("hex").slice(0, 16)
}

/** 读本地会话缓存；文件缺失/损坏一律当没有，绝不因为缓存坏了把请求打死。 */
export function readCachedSession(environment = process.env) {
  try {
    const path = sessionCachePath(environment)
    if (!existsSync(path)) return null
    const parsed = JSON.parse(readFileSync(path, "utf8"))
    if (!parsed || typeof parsed.cookie !== "string" || !parsed.cookie) return null
    return {
      cookie: parsed.cookie,
      csrf: String(parsed.csrf ?? ""),
      userId: String(parsed.userId ?? ""),
      username: String(parsed.username ?? ""),
      from: String(parsed.from ?? ""),
      refreshedAt: Number(parsed.refreshedAt) || 0,
    }
  } catch {
    return null
  }
}

/** 原子写缓存（同目录临时文件 + rename），失败只当没缓存，不抛给调用方。 */
export function writeCachedSession(entry, environment = process.env) {
  try {
    const dir = configDirOf(environment)
    mkdirSync(dir, { recursive: true })
    const path = sessionCachePath(environment)
    const payload = {
      cookie: String(entry?.cookie ?? ""),
      csrf: String(entry?.csrf ?? ""),
      userId: String(entry?.userId ?? ""),
      username: String(entry?.username ?? ""),
      from: String(entry?.from ?? ""),
      refreshedAt: Number(entry?.refreshedAt) || Date.now(),
    }
    if (!payload.cookie) return false
    const tmp = `${path}.tmp-${process.pid}`
    writeFileSync(tmp, JSON.stringify(payload))
    renameSync(tmp, path)
    return true
  } catch {
    return false
  }
}

export function clearCachedSession(environment = process.env) {
  try {
    const path = sessionCachePath(environment)
    if (existsSync(path)) writeFileSync(path, "{}")
    return true
  } catch {
    return false
  }
}

/** 缓存还能不能用：新鲜度 + 账号一致（宿主凭据换了号就别再拿旧号顶替）。 */
export function freshCachedSession(auth, { environment = process.env, now = Date.now(), ttlMs = SESSION_CACHE_TTL_MS } = {}) {
  const cached = readCachedSession(environment)
  if (!cached?.cookie) return null
  if (now - cached.refreshedAt > ttlMs) return null
  // 「这份缓存是从哪把宿主凭据换来的」——换登录后指纹对不上就自动作废，不会拿旧号顶新号。
  if (cached.from) {
    return sessionFingerprint(readCredential(auth).cookie) === cached.from ? cached : null
  }
  // 老缓存没有指纹：退回账号 id 比对；两边都没有 id 时不用它（宁可重登，不可串号）。
  const authUserId = String(auth?.["meta" + "adata"]?.userId ?? "")
  if (!authUserId) return null
  if (cached.userId && authUserId !== cached.userId) return null
  return cached
}

/** 宿主凭据 + （更新的）本地缓存 → 实际用于请求的 cookie/csrf。 */
export function readSessionCredential(auth, options = {}) {
  const base = readCredential(auth)
  const cached = freshCachedSession(auth, options)
  if (!cached) return base
  return { cookie: cached.cookie, csrf: cached.csrf || base.csrf }
}

/**
 * 用固定 profile 静默取一次当前会话（无头浏览器，不弹窗、不需要扫码）。
 * 任何一步不成立都返回 null —— 调用方据此退回「需要重新登录」，而不是抛错。
 */
export async function refreshSession({
  credentialCookie = "",
  fetchImpl = fetchWith,
  environment = process.env,
  signal,
  timeoutMs = 30_000,
  launch = profileSession,
  seed = profileSeed,
  now = Date.now,
} = {}) {
  const readOnce = async () => {
    try {
      const cookies = await launch({ environment, signal, timeoutMs })
      return cookies?.cookie ? cookies : null
    } catch {
      return null
    }
  }
  const verifyOnce = async (cookies) => {
    try {
      const user = await readUser(withFetcher({ cookie: cookies.cookie, csrf: cookies.csrf }, fetchImpl), { signal, timeoutMs: 10_000, retries: 0 })
      return user?.userId ? user : null
    } catch {
      return null
    }
  }

  let cookies = await readOnce()
  let user = cookies ? await verifyOnce(cookies) : null
  // profile 里没有还活着的会话（首次安装、profile 被删、会话先过期）：把宿主凭据灌回去再读一次。
  // 这一步让老用户不用重新扫码 —— 只是把手上那把还有效的 Cookie 迁移进持久 profile。
  //
  // 但灌之前必须先验证「这把凭据本身还是好的」：凭据正是被站点拒绝的那把时（401 的常见情形），
  // 灌进去只会把 profile 里原本还能用的会话覆盖掉 —— 越修越坏（1.3.2 实机踩到过）。
  if (!user && credentialCookie && typeof seed === "function") {
    const credentialStillValid = await verifyOnce({ cookie: credentialCookie, csrf: "" }) !== null
    if (credentialStillValid) {
      try { await seed(credentialCookie, { environment, signal, timeoutMs }) } catch {}
      cookies = await readOnce()
      if (cookies) user = await verifyOnce(cookies)
    }
  }
  if (!user || !cookies) return null
  const username = String(user.username ?? user.nickName ?? "")
  return {
    cookie: cookies.cookie,
    csrf: String(cookies.csrf ?? ""),
    userId: String(user.userId),
    username,
    user,
    refreshedAt: now(),
  }
}

// 冷却与单飞是模块级的：并发请求共享同一次刷新，别各拉一个浏览器。
// 初值取 -Infinity：第一次自愈不该被「时钟起点」当成冷却中（注入假时钟的测试尤其明显）。
let healAttemptAt = Number.NEGATIVE_INFINITY
let healInFlight = null

export function resetSessionHeal() {
  healAttemptAt = Number.NEGATIVE_INFINITY
  healInFlight = null
}

/**
 * 生成 http 层用的自愈函数：入参当前凭据，出参换到新 Cookie 的凭据（失败返回 null）。
 * 作为 credential.healer 挂在实例上（与 fetcher 同一条约定），不做模块级单例覆盖。
 */
export function healRuntime(fetcher = null, {
  environment = process.env,
  now = Date.now,
  cooldownMs = Number(environment?.DDESIGN_HEAL_COOLDOWN_MS) || HEAL_COOLDOWN_MS,
  refresh = refreshSession,
} = {}) {
  const fetchImpl = typeof fetcher === "function" ? fetcher : fetchWith
  return async (credential, { signal } = {}) => {
    // 单飞优先于冷却：并发的 401 应该等同一次刷新的结果，而不是第二个直接拿 null。
    if (healInFlight) return healInFlight
    if (now() - healAttemptAt < cooldownMs) return null
    healAttemptAt = now()
    healInFlight = (async () => {
      const refreshed = await refresh({ credentialCookie: String(credential?.cookie ?? ""), fetchImpl, environment, signal })
      if (!refreshed?.cookie) return null
      writeCachedSession({ ...refreshed, from: sessionFingerprint(credential.cookie) }, environment)
      return { ...credential, cookie: refreshed.cookie, csrf: refreshed.csrf || credential.csrf }
    })().catch(() => null).finally(() => { healInFlight = null })
    return healInFlight
  }
}

/** 插件各钩子统一入口：宿主凭据 → 运行时凭据（最新会话 + 实例 fetch + 自愈钩子）。 */
export function runtimeCredential(auth, fetcher = null, { environment = process.env } = {}) {
  const base = readSessionCredential(auth, { environment })
  const credential = withFetcher(base, fetcher)
  // DDESIGN_HEAL=0：不想让插件自己拉浏览器的人可以整体关掉（关掉就退回「401 请重新登录」）
  if (environment?.DDESIGN_HEAL === "0") return credential
  return { ...credential, healer: healRuntime(fetcher, { environment }) }
}
