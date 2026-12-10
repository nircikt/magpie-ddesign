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
  return cookie
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && line.includes("="))
    .join("; ")
}

export function csrfOf(auth, cookie) {
  const metadata = auth?.metadata ?? {}
  const direct = String(metadata.csrf ?? metadata.xsrf ?? "").trim()
  if (direct) return direct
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

export function hasCredential(auth) {
  return cookieOf(auth).length > 0
}

/** 账号展示名：优先站点昵称，其次 uid。 */
export function accountLabelOf(auth) {
  const metadata = auth?.metadata ?? {}
  return String(metadata.username || metadata.nickname || auth?.accountId || "").trim()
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
