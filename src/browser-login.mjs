// 浏览器登录：起一个带远程调试端口的独立 Chromium（Chrome / Edge / Brave / Chromium），
// 用户在窗口里扫码或手机号登录，插件通过 CDP 读 d.design 的 Cookie 并校验。
//
// 设计取舍：
// - 独立临时 profile，不碰用户日常浏览器；登录完即关闭并删除 profile。
// - --no-proxy-server：站点的验证码/滑块资源常被系统代理拦掉（踩过一次），登录窗口必须直连。
// - 找不到浏览器时，插件还提供「粘贴 Cookie」方式，登录不会因为环境卡死。

import { spawn } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { get as httpGet } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { LOGIN_URL } from "./context.mjs"

const PROFILE_PREFIX = "magpie-ddesign-"
const START_TIMEOUT_MS = 30_000
const DEFAULT_LOGIN_TIMEOUT_MS = 5 * 60_000
const MAX_LOGIN_TIMEOUT_MS = 15 * 60_000

/**
 * 持久 profile：登录态放这里，插件才能在没有用户参与时再从同一个源头读一次会话。
 * DDESIGN_PROFILE 可改位置；DDESIGN_KEEP_PROFILE=0 回到「临时 profile、登录完即删」的旧行为。
 */
export function profileDirOf(environment = process.env) {
  if (environment?.DDESIGN_PROFILE) return environment.DDESIGN_PROFILE
  const home = environment?.USERPROFILE || environment?.HOME || tmpdir()
  return join(home, ".config", "magpie", "ddesign-profile")
}

export function keepProfile(environment = process.env) {
  return environment?.DDESIGN_KEEP_PROFILE !== "0"
}

export function loginTimeoutMs(environment = process.env) {
  const raw = Number(environment?.DDESIGN_LOGIN_TIMEOUT_MS)
  if (!Number.isFinite(raw) || raw <= 0) return DEFAULT_LOGIN_TIMEOUT_MS
  return Math.min(MAX_LOGIN_TIMEOUT_MS, Math.max(60_000, raw))
}

export function browserCandidates(environment = process.env, platformName = process.platform) {
  const candidates = []
  if (environment?.DDESIGN_BROWSER) candidates.push(environment.DDESIGN_BROWSER)
  if (platformName === "win32") {
    const roots = [environment.LOCALAPPDATA, environment.PROGRAMFILES, environment["PROGRAMFILES(X86)"]].filter(Boolean)
    for (const root of roots) {
      candidates.push(join(root, "Google", "Chrome", "Application", "chrome.exe"))
      candidates.push(join(root, "Microsoft", "Edge", "Application", "msedge.exe"))
      candidates.push(join(root, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"))
      candidates.push(join(root, "Chromium", "Application", "chrome.exe"))
    }
  } else if (platformName === "darwin") {
    for (const name of ["Google Chrome", "Microsoft Edge", "Brave Browser", "Chromium"]) {
      candidates.push(`/Applications/${name}.app/Contents/MacOS/${name}`)
    }
  } else {
    candidates.push(
      "/usr/bin/google-chrome",
      "/usr/bin/google-chrome-stable",
      "/usr/bin/chromium",
      "/usr/bin/chromium-browser",
      "/usr/bin/microsoft-edge",
      "/snap/bin/chromium",
    )
  }
  return [...new Set(candidates)].filter((candidate) => existsSync(candidate))
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** CDP 调试端口是本机回环：必须直连，不能走宿主固化的系统代理（audit-24 D16）。 */
function loopbackJson(port, path, signal, timeoutMs = 5_000) {
  return new Promise((resolve, reject) => {
    const req = httpGet({ host: "127.0.0.1", port, path, timeout: timeoutMs }, (res) => {
      let text = ""
      res.setEncoding("utf8")
      res.on("data", (chunk) => {
        text += chunk
        if (text.length > 1024 * 1024) { req.destroy(); reject(new Error("CDP 响应过大")) }
      })
      res.on("end", () => { try { resolve(JSON.parse(text)) } catch (error) { reject(error) } })
      res.on("error", reject)
    })
    req.on("timeout", () => { req.destroy(); reject(new Error("CDP /json 超时")) })
    req.on("error", reject)
    if (signal) {
      if (signal.aborted) { req.destroy(); reject(new Error("登录已取消")); return }
      const onAbort = () => { req.destroy(); reject(new Error("登录已取消")) }
      signal.addEventListener("abort", onAbort, { once: true })
      req.on("close", () => signal.removeEventListener("abort", onAbort))
    }
  })
}

export async function readCookies(port, signal) {
  // /json 也要超时 + 可取消：调试端口接受连接但不响应时，裸 fetch 会让登录循环永久停摆，
  // 用户取消无效、finally 不执行、浏览器窗口与临时 profile 泄漏（audit-109 P2-4）
  const targets = await loopbackJson(port, "/json", signal)
  const page = targets.find((target) => target.type === "page" && String(target.url).includes("d.design")) ?? targets.find((target) => target.type === "page")
  if (!page) return null
  const socket = new WebSocket(page.webSocketDebuggerUrl)
  await new Promise((resolve, reject) => {
    // open 挂死会让整个登录循环停摆（finally 都跑不到），必须有超时；
    // 超时/失败时 socket 还在 CONNECTING，不 close 会每轮泄漏一个 pending 连接（audit-111 P3-3）
    const fail = (error) => { clearTimeout(timer); try { socket.close() } catch {} reject(error) }
    const timer = setTimeout(() => fail(new Error("CDP WebSocket 连接超时")), 10_000)
    socket.addEventListener("open", () => { clearTimeout(timer); resolve() }, { once: true })
    socket.addEventListener("error", () => fail(new Error("CDP WebSocket 连接失败")), { once: true })
  })
  try {
    const cookies = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("CDP 读取超时")), 10_000)
      socket.addEventListener("message", (event) => {
        // 所有插件共用宿主进程：畸形帧 JSON.parse 抛出去会崩掉整个 magpie
        let message = null
        try { message = JSON.parse(String(event.data)) } catch { return }
        if (message.id !== 1) return
        clearTimeout(timer)
        resolve(message?.result?.cookies ?? [])
      })
      socket.send(JSON.stringify({ id: 1, method: "Network.getAllCookies" }))
    })
    const now = Date.now() / 1000
    const scoped = cookies.filter((cookie) => String(cookie.domain).includes("d.design") && !(Number(cookie.expires) > 0 && Number(cookie.expires) < now))
    if (scoped.length === 0) return null
    // Dedupe by name: the more specific (longer) domain wins, so .d.design and host-only duplicates do not overwrite each other.
    const byName = new Map()
    for (const item of scoped) {
      const prev = byName.get(item.name)
      const rank = String(item.domain ?? "").replace(/^\./, "").length
      const prevRank = prev ? String(prev.domain ?? "").replace(/^\./, "").length : -1
      if (!prev || rank >= prevRank) byName.set(item.name, item)
    }
    const picked = [...byName.values()]
    const cookie = picked.map((item) => `${item.name}=${item.value}`).join("; ")
    const csrf = picked.find((item) => item.name === "XSRF-TOKEN")?.value ?? ""
    return { cookie, csrf }
  } finally {
    socket.close()
  }
}

/**
 * @param {object} options
 * @param {(cookies: {cookie:string, csrf:string}, ctx: {signal?:AbortSignal}) => Promise<{ok:boolean, error?:string, account?:object}>} options.verify
 */
export async function browserLogin({
  url = LOGIN_URL,
  timeoutMs = loginTimeoutMs(),
  startTimeoutMs = START_TIMEOUT_MS,
  environment = process.env,
  platformName = process.platform,
  verify = async () => ({ ok: true }),
  signal,
  onProgress = () => {},
} = {}) {
  const executable = browserCandidates(environment, platformName)[0]
  // 已经取消就别再闪一个浏览器窗口出来
  if (signal?.aborted) return { type: "failed", error: "登录已取消" }
  if (!executable) {
    return {
      type: "failed",
      error: "没有找到 Chrome / Edge / Chromium。装一个，或用「粘贴 Cookie」登录（DDESIGN_BROWSER 可指定浏览器路径）。",
    }
  }
  const persistent = keepProfile(environment)
  const profile = persistent ? profileDirOf(environment) : mkdtempSync(join(tmpdir(), PROFILE_PREFIX))
  if (persistent) {
    try { mkdirSync(profile, { recursive: true }) } catch {}
  }
  let closed = false
  const child = spawn(executable, [
    "--remote-debugging-port=0",
    `--user-data-dir=${profile}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-extensions",
    "--disable-background-networking",
    "--disable-sync",
    "--disable-blink-features=AutomationControlled",
    "--exclude-switches=enable-automation",
    "--no-proxy-server",
    "--lang=zh-CN",
    "--window-size=1100,780",
    url,
  ], { stdio: "ignore", windowsHide: false })

  // 必须挂 error 监听：所有插件跑在同一个宿主进程里，spawn 失败（EACCES/被安全软件拦）
  // 会变成未捕获的 'error' 事件，把整个 magpie 拖崩。
  let spawnError = null
  child.on("error", (error) => { spawnError = error })
  child.on("exit", () => { closed = true })

  let closing = null
  const close = () => {
    if (closing) return closing
    closing = (async () => {
      if (platformName === "win32" && child.pid && child.exitCode === null) {
        try { spawn("taskkill", ["/pid", String(child.pid), "/t", "/f"], { stdio: "ignore", windowsHide: true }) } catch {}
      }
      if (child.exitCode === null) {
        try { child.kill() } catch {}
      }
      await sleep(300)
      // 持久 profile 要留着给「免扫码续期」用；只有临时模式才删。
      if (persistent) return
      // Windows 上 taskkill 是异步的，Chrome 可能还锁着 profile 文件：多试几轮再放弃。
      for (let attempt = 0; attempt < 4; attempt += 1) {
        try {
          rmSync(profile, { recursive: true, force: true })
          break
        } catch {
          await sleep(400)
        }
      }
      if (existsSync(profile) && process.env.DDESIGN_DEBUG === "1") {
        console.error("[ddesign-debug] 临时 profile 清理失败，可手动删除:", profile)
      }
    })()
    return closing
  }

  const onAbort = () => { if (!closed) { closed = true; void close() } }
  signal?.addEventListener("abort", onAbort, { once: true })

  try {
    const portFile = join(profile, "DevToolsActivePort")
    const deadline = Date.now() + startTimeoutMs
    let port = 0
    while (Date.now() < deadline) {
      if (signal?.aborted) return { type: "failed", error: "登录已取消" }
      if (spawnError) return { type: "failed", error: `浏览器启动失败：${spawnError.message}` }
      if (child.exitCode !== null) return { type: "failed", error: "浏览器窗口被关掉了，重新点一次登录。" }
      if (existsSync(portFile)) {
        const value = Number(readFileSync(portFile, "utf8").split(/\r?\n/)[0])
        if (Number.isFinite(value) && value > 0) { port = value; break }
      }
      await sleep(200)
    }
    if (!port) return { type: "failed", error: "浏览器没有打开调试端口，换一个浏览器或用「粘贴 Cookie」登录。" }

    onProgress("浏览器已打开：在窗口里用手机号 / 扫码登录堆友，登录成功后会自动关闭。")
    const loginDeadline = Date.now() + timeoutMs
    let lastError = ""
    let waitMs = 1000
    let lastCookie = ""
    let lastVerifyAt = 0
    while (Date.now() < loginDeadline) {
      if (signal?.aborted) return { type: "failed", error: "登录已取消" }
      if (child.exitCode !== null) return { type: "failed", error: lastError || "浏览器窗口被关掉了，重新点一次登录。" }
      try {
        const cookies = await readCookies(port, signal)
        if (cookies) {
          // 匿名期 Cookie 不变就不重复打站点校验：变了或距上次校验 ≥10s 才 verify（audit-24 D26）。
          const changed = cookies.cookie !== lastCookie
          const due = Date.now() - lastVerifyAt >= 10_000
          if (changed || due) {
            lastCookie = cookies.cookie
            lastVerifyAt = Date.now()
            const verification = await verify(cookies, { signal })
            if (verification?.ok) {
              return { type: "success", cookie: cookies.cookie, csrf: cookies.csrf, account: verification.account ?? null }
            }
            lastError = String(verification?.error ?? "")
          }
        }
      } catch (error) {
        lastError = String(error?.message ?? error)
      }
      // 匿名访问也会下发 Cookie；每秒 verify 一次会在 5 分钟里打上百次站点请求。
      await sleep(waitMs)
      waitMs = Math.min(5000, waitMs * 2)
    }
    return { type: "failed", error: lastError || "等待登录超时。可以再试一次，或用「粘贴 Cookie」登录。" }
  } finally {
    signal?.removeEventListener("abort", onAbort)
    closed = true
    await close()
  }
}

/**
 * 打开一个 CDP 会话。所有插件共用宿主进程：畸形帧一律吞掉，绝不让 JSON.parse 把 magpie 拖崩。
 */
async function openCdp(port, { signal, timeoutMs = 10_000 } = {}) {
  const targets = await loopbackJson(port, "/json", signal, timeoutMs)
  const page = targets.find((target) => target.type === "page") ?? targets[0]
  if (!page?.webSocketDebuggerUrl) throw new Error("CDP 没有可用 target")
  const socket = new WebSocket(page.webSocketDebuggerUrl)
  await new Promise((resolve, reject) => {
    const fail = (error) => { clearTimeout(timer); try { socket.close() } catch {} reject(error) }
    const timer = setTimeout(() => fail(new Error("CDP WebSocket 连接超时")), timeoutMs)
    socket.addEventListener("open", () => { clearTimeout(timer); resolve() }, { once: true })
    socket.addEventListener("error", () => fail(new Error("CDP WebSocket 连接失败")), { once: true })
  })
  let seq = 0
  const waiting = new Map()
  socket.addEventListener("message", (event) => {
    let message = null
    try { message = JSON.parse(String(event.data)) } catch { return }
    const waiter = waiting.get(message.id)
    if (!waiter) return
    waiting.delete(message.id)
    if (message.error) waiter.reject(new Error(String(message.error.message ?? "CDP 错误")))
    else waiter.resolve(message.result ?? {})
  })
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++seq
    const timer = setTimeout(() => { waiting.delete(id); reject(new Error(`CDP ${method} 超时`)) }, timeoutMs)
    waiting.set(id, {
      resolve: (value) => { clearTimeout(timer); resolve(value) },
      reject: (error) => { clearTimeout(timer); reject(error) },
    })
    socket.send(JSON.stringify({ id, method, params }))
  })
  return { send, close: () => { try { socket.close() } catch {} } }
}

/**
 * 结束用这个 profile 起的所有 Chrome。
 * 只 taskkill 我们 spawn 的 pid 不够：浏览器进程会再派生 crashpad / gpu / network / renderer，
 * 它们继续握着 profile 锁 —— 下一次启动就变成「秒退、无窗口、无端口文件」（这一版踩过这个坑）。
 */
function killProfileProcesses(profile, platformName) {
  return new Promise((resolve) => {
    if (platformName !== "win32") { resolve(); return }
    const escaped = String(profile).replace(/'/g, "''")
    const script = `Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" | Where-Object { $_.CommandLine -like '*${escaped}*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`
    let child = null
    try { child = spawn("powershell", ["-NoProfile", "-NonInteractive", "-Command", script], { stdio: "ignore", windowsHide: true }) } catch { resolve(); return }
    const done = () => resolve()
    child.on("error", done)
    child.on("exit", done)
    setTimeout(done, 5_000)
  })
}

/** 起一个无头浏览器指向持久 profile；返回 {port, profile, stop}，起不来返回 null（stop 已调用）。 */
async function launchProfileBrowser({ environment = process.env, platformName = process.platform, timeoutMs = 25_000, signal } = {}) {
  const executable = browserCandidates(environment, platformName)[0]
  if (!executable) return null
  const profile = profileDirOf(environment)
  try { mkdirSync(profile, { recursive: true }) } catch {}
  if (signal?.aborted) return null

  const portFile = join(profile, "DevToolsActivePort")
  // 旧端口文件留着会被误读成这次启动的端口
  try { rmSync(portFile, { force: true }) } catch {}

  const child = spawn(executable, [
    "--remote-debugging-port=0",
    `--user-data-dir=${profile}`,
    "--headless=new",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-extensions",
    "--disable-background-networking",
    "--disable-sync",
    "--disable-gpu",
    "--no-proxy-server",
    "--lang=zh-CN",
    LOGIN_URL,
  ], { stdio: "ignore", windowsHide: true })

  let spawnError = null
  child.on("error", (error) => { spawnError = error })

  const budget = Math.max(5_000, Math.min(40_000, timeoutMs))
  const deadline = Date.now() + budget
  let port = 0
  let exitedAt = 0
  while (Date.now() < deadline) {
    if (signal?.aborted || spawnError) break
    // Chrome 启动器会先退出、浏览器进程仍在跑（Windows 上很常见）：不能拿子进程退出当失败。
    // 只有「退出了且 3 秒内没写出端口文件」才判起不来。
    if (child.exitCode !== null) {
      if (!exitedAt) exitedAt = Date.now()
      if (Date.now() - exitedAt > 3_000 && !existsSync(portFile)) break
    }
    if (existsSync(portFile)) {
      const value = Number(readFileSync(portFile, "utf8").split(/\r?\n/)[0])
      if (Number.isFinite(value) && value > 0) { port = value; break }
    }
    await sleep(200)
  }

  const stop = async () => {
    if (port) {
      // 优雅关闭：硬杀会让 Chrome 把会话/缓存写坏，派生进程也杀不干净
      try {
        const cdp = await openCdp(port, { timeoutMs: 3_000 })
        await cdp.send("Browser.close")
        cdp.close()
      } catch {}
      await sleep(300)
    }
    if (platformName === "win32" && child.pid && child.exitCode === null) {
      try { spawn("taskkill", ["/pid", String(child.pid), "/t", "/f"], { stdio: "ignore", windowsHide: true }) } catch {}
    }
    if (child.exitCode === null) { try { child.kill() } catch {} }
    await killProfileProcesses(profile, platformName)
    try { rmSync(portFile, { force: true }) } catch {}
  }

  if (!port) { await stop(); return null }
  return { port, profile, stop }
}

/**
 * 用持久 profile 静默读一次当前会话：无头启动，不弹窗、不需要用户扫码。
 * 返回 {cookie, csrf}；没浏览器 / 起不来 / 读不到 Cookie 一律 null（调用方退回「需要重新登录」）。
 */
export async function profileSession({ environment = process.env, platformName = process.platform, timeoutMs = 25_000, signal } = {}) {
  const launch = await launchProfileBrowser({ environment, platformName, timeoutMs, signal })
  if (!launch) return null
  try {
    // 冷启动时首个文档要几秒才把会话建起来：在预算内重试，而不是读一次就放弃
    const budget = Math.max(5_000, Math.min(40_000, timeoutMs))
    const readDeadline = Date.now() + budget
    while (Date.now() < readDeadline) {
      if (signal?.aborted) return null
      try {
        const cookies = await readCookies(launch.port, signal)
        if (cookies?.cookie) return cookies
      } catch {}
      await sleep(700)
    }
    return null
  } finally {
    await launch.stop()
  }
}

/**
 * 把凭据里的 Cookie 灌回 profile（免登录迁移）：逐条 CDP Network.setCookie。
 * 返回成功条数；0 表示这一路不通，调用方按「需要重新登录」处理。
 */
export async function profileSeed(cookieHeader, { environment = process.env, platformName = process.platform, timeoutMs = 25_000, signal } = {}) {
  const pairs = []
  for (const piece of String(cookieHeader ?? "").split(";")) {
    const text = piece.trim()
    const eq = text.indexOf("=")
    if (eq > 0 && eq < text.length - 1) pairs.push([text.slice(0, eq).trim(), text.slice(eq + 1)])
  }
  if (pairs.length === 0) return 0
  const launch = await launchProfileBrowser({ environment, platformName, timeoutMs, signal })
  if (!launch) return 0
  try {
    const cdp = await openCdp(launch.port, { signal, timeoutMs: 10_000 })
    try {
      let seeded = 0
      for (const [name, value] of pairs) {
        try {
          const result = await cdp.send("Network.setCookie", { name, value, url: LOGIN_URL, path: "/" })
          if (result?.success !== false) seeded += 1
        } catch {}
      }
      return seeded
    } finally {
      cdp.close()
    }
  } catch {
    return 0
  } finally {
    await launch.stop()
  }
}
