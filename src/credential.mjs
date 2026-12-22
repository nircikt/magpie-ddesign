// 登录态读取：浏览器登录存 metadata.cookie + metadata.csrf，
// 粘贴 Cookie 登录把整段 Cookie 存在 auth.key（api 方式）。
// 两种都从 Cookie 里兜底解析 XSRF-TOKEN，避免缺 csrf 时请求被拒。

import { createHash } from "node:crypto"

export function cookieOf(auth) {
  const metadata = auth?.metadata ?? {}
  const raw = [
    metadata.cookie,
    metadata.cookies,
    auth?.access,
    auth?.key,
    auth?.token,
  ]
  for (const value of raw) {
    const text = normalizeCookie(String(value ?? "").trim())
    if (text) return text
  }
  return ""
}

/** 浏览器登录存的 access 是 `name=value; name=value`，也可能是整段 Cookie 头。 */
function normalizeCookie(text) {
  if (!text) return ""
  let cookie = text
  if (/^cookie:\s*/i.test(cookie)) cookie = cookie.replace(/^cookie:\s*/i, "")
  if (cookie.startsWith("Bearer ")) return ""
  const pairs = cookie
    .split(/\r?\n/)
    .flatMap((line) => line.split(";"))
    .map((pair) => pair.trim())
    .filter((pair) => pair && pair.includes("="))
  // 同名 cookie 去重（多域/多次 Set-Cookie 会重复）：保留最后一次值，顺序按首次出现。
  const order = []
  const values = new Map()
  for (const pair of pairs) {
    const eq = pair.indexOf("=")
    const name = pair.slice(0, eq).trim()
    if (!name) continue
    if (!values.has(name)) order.push(name)
    values.set(name, pair.slice(eq + 1).trim())
  }
  return order.map((name) => `${name}=${values.get(name)}`).join("; ")
}

export function csrfOf(auth, cookie) {
  const metadata = auth?.metadata ?? {}
  const direct = String(metadata.csrf ?? metadata.xsrf ?? "").trim()
  if (direct) {
    // 浏览器/粘贴来源的 csrf 可能是 URL 编码态（%2B/%3D）：与 Cookie 兜底解析同口径解码，
    // 否则 x-csrf-token 与站点 XSRF-TOKEN 不一致被 403（audit-24 D17）。
    try { return decodeURIComponent(direct) } catch { return direct }
  }
  const match = /(?:^|;\s*)XSRF-TOKEN=([^;]+)/.exec(cookie)
  if (!match) return ""
  // 坏转义（`abc%`）会让 decodeURIComponent 抛 URIError，进而把 loader/usage/action 全崩掉
  try {
    return decodeURIComponent(match[1])
  } catch {
    return match[1]
  }
}

export function readCredential(auth) {
  const cookie = cookieOf(auth)
  return { cookie, csrf: csrfOf(auth, cookie) }
}

/** 稳定账号 id：站点 userId > accountId > Cookie 指纹（不能拿 Cookie 片段，那是凭据）。 */
export function accountIdOf(user, cookie) {
  for (const value of [user?.userId, user?.uid, user?.id, user?.accountId, user?.memberId]) {
    const text = String(value ?? "").trim()
    if (text && text !== "0" && text !== "undefined" && text !== "null") return text
  }
  const named = String(user?.username ?? user?.nickName ?? "").trim()
  if (named) return named
  if (!cookie) return ""
  return `cookie:${createHash("sha256").update(String(cookie)).digest("hex").slice(0, 16)}`
}
