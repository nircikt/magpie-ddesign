// auth 钩子：登录、用量、请求转发、卡片按钮、每日签到。
//
// 这里的每个动作都是"账号持有人自己在网站上做的那一步"：
// 读余额 / 读任务 / 点签到 / 领取已经达成的任务奖励。
// 问卷、认证、体验类任务只领取站点已经判定完成的奖励，不代做内容。

import { ACTIVITY_URL, AGENT_BASE, WEB_BASE } from "./context.mjs"
import { accountIdOf, readCredential } from "./credential.mjs"
import { errorResponse, isSignInError } from "./http.mjs"
import { browserLogin } from "./browser-login.mjs"
import { claimAll, claimDaily, readBalance, readExpiring, readRecent, readTasks, readUser } from "./points.mjs"
import { apiIdOf } from "./models.mjs"
import { aggregateChat, filterSseStream, readChatPayload } from "./sse.mjs"
import { createImage, createVideo, waitForTask } from "./media.mjs"

async function verifyCookie(cookies, { signal } = {}) {
  const credential = { cookie: cookies.cookie, csrf: cookies.csrf }
  try {
    const user = await readUser(credential, { signal })
    if (!user?.userId) return { ok: false, error: "登录成功但没读到账号信息，请重试一次" }
    await readBalance(credential, { signal })
    return { ok: true, account: user }
  } catch (error) {
    if (isSignInError(error)) return { ok: false, error: "还没有登录完成" }
    return { ok: false, error: String(error?.message ?? error) }
  }
}

function successFromUser(cookies, user) {
  const accountId = accountIdOf(user, cookies.cookie)
  if (!accountId) return null
  const username = String(user?.username ?? user?.nickName ?? accountId)
  return {
    type: "success",
    access: cookies.cookie,
    accountId,
    metadata: {
      cookie: cookies.cookie,
      username,
      nickname: username,
      userId: String(user?.userId ?? ""),
      pointAccountId: String(user?.pointAccountId ?? ""),
      avatar: String(user?.avatar ?? ""),
    },
  }
}

export function methodsHook() {
  return [
    {
      type: "oauth",
      label: "浏览器登录（手机号 / 扫码）",
      authorize: async () => ({
        url: `${WEB_BASE}/`,
        method: "auto",
        opened: true,
        instructions: "在弹出的浏览器窗口里登录堆友（手机号或扫码）。登录成功后窗口会自动关闭；没装 Chrome / Edge 就用下面的「粘贴 Cookie」。",
        async callback(_value, { signal, onProgress } = {}) {
          const result = await browserLogin({ verify: verifyCookie, signal, onProgress })
          if (result.type !== "success") return { type: "failed", error: result.error }
          const success = successFromUser({ cookie: result.cookie, csrf: result.csrf }, result.account)
          if (!success) return { type: "failed", error: "登录成功但账号 id 为空，请重试一次" }
          return success
        },
      }),
    },
    {
      type: "api",
      label: "粘贴 Cookie（没有浏览器时用）",
      placeholder: "XSRF-TOKEN=...; cna=...; JSESSIONID=...",
      async authorize(inputs) {
        const raw = Array.isArray(inputs) ? inputs[0] : inputs
        const cookie = String(raw ?? "").trim().replace(/^cookie:\s*/i, "")
        if (!cookie.includes("=")) return { type: "failed", error: "把浏览器里 d.design 的整段 Cookie 粘进来（F12 → Application → Cookies）" }
        const csrf = /(?:^|;\s*)XSRF-TOKEN=([^;]+)/.exec(cookie)?.[1] ?? ""
        try {
          const user = await readUser({ cookie, csrf })
          if (!user?.userId) return { type: "failed", error: "这段 Cookie 读不到账号，确认是在 d.design 登录后的 Cookie" }
          const success = successFromUser({ cookie, csrf }, user)
          if (!success) return { type: "failed", error: "账号 id 为空，请重试" }
          return { type: "success", key: cookie, accountId: success.accountId, metadata: success.metadata }
        } catch (error) {
          return { type: "failed", error: String(error?.message ?? error) }
        }
      },
    },
  ]
}

function planOf(teamId, user) {
  const team = String(teamId || user?.teamId || "")
  if (team === "DUIYOU") return "个人版"
  return String(user?.teamName || team || "团队版")
}

export function usageHook() {
  return async (getAuth) => {
    const credential = readCredential(await getAuth())
    if (!credential.cookie) return { error: "未登录堆友", signIn: "none" }
    try {
      const [balance, user, tasks, expiring, recent] = await Promise.all([
        readBalance(credential),
        readUser(credential).catch(() => null),
        readTasks(credential).catch(() => null),
        readExpiring(credential).catch(() => null),
        readRecent(credential).catch(() => null),
      ])
      const dueToday = expiring?.pointCount ?? (recent?.pointExpireDate && Date.parse(recent.pointExpireDate) - Date.now() < 24 * 3600_000 ? recent.pointCount : null)
      const windows = [
        {
          name: "堆豆",
          used: 0,
          limit: Math.max(1, balance.amount),
          amount: balance.amount,
          unit: "堆豆",
          display: `剩余 ${balance.amount} 堆豆`,
        },
        ...(dueToday ? [{ name: "今日到期", textOnly: true, display: `${dueToday} 个今天到期` }] : []),
        ...(tasks ? [{
          name: "任务",
          textOnly: true,
          display: `可领 ${tasks.filter((task) => !task.finished && task.taskType !== "EVERYDAY").length} / ${tasks.length} 个`,
        }] : []),
      ]
      return {
        plan: planOf(balance.teamId, user),
        user: String(user?.username ?? balance.userId ?? ""),
        signIn: "kept",
        windows,
        actions: [
          { id: "claim-all", label: "领取任务与签到奖励" },
          { id: "activity", label: "打开活动页" },
          { id: "refresh", label: "刷新堆豆" },
        ],
      }
    } catch (error) {
      if (isSignInError(error)) return { error: "堆友登录已失效，请重新登录", signIn: "expired" }
      return { error: String(error?.message ?? error) }
    }
  }
}

function bodyOf(init) {
  try {
    return JSON.parse(typeof init?.body === "string" ? init.body : new TextDecoder().decode(init?.body))
  } catch {
    return null
  }
}

function mediaResult(works, extra = {}) {
  return new Response(JSON.stringify({
    created: Math.floor(Date.now() / 1000),
    data: works.map((item) => ({ url: item.url, ...(item.cover ? { cover_url: item.cover } : {}), ...(item.duration ? { duration: item.duration } : {}) })),
    ...extra,
  }), { status: 200, headers: { "content-type": "application/json" } })
}

async function handleImage(credential, init) {
  const body = bodyOf(init) ?? {}
  if (!body.prompt) return new Response(JSON.stringify({ error: { type: "invalid_request", message: "prompt 必填" } }), { status: 400, headers: { "content-type": "application/json" } })
  const apiId = apiIdOf(body.model ?? "")
  const task = await createImage(credential, {
    apiId,
    prompt: String(body.prompt),
    n: Number(body.n ?? 1),
    size: body.size,
  })
  const status = await waitForTask(credential, task.publicId, { intervalMs: 2000, timeoutMs: 600000 })
  return mediaResult(status.works, { cost: status.costPoint })
}

async function handleVideo(credential, init) {
  const body = bodyOf(init) ?? {}
  if (!body.prompt) return new Response(JSON.stringify({ error: { type: "invalid_request", message: "prompt 必填" } }), { status: 400, headers: { "content-type": "application/json" } })
  const apiId = apiIdOf(body.model ?? "")
  const task = await createVideo(credential, {
    apiId,
    prompt: String(body.prompt),
    duration: Number(body.duration ?? body.seconds ?? 5),
    size: body.size,
  })
  const status = await waitForTask(credential, task.publicId, { intervalMs: 3000, timeoutMs: 900000 })
  return mediaResult(status.works, { cost: status.costPoint })
}

function jsonFromPayload(chunks, model) {
  return new Response(JSON.stringify(aggregateChat(chunks, { model })), {
    status: 200,
    headers: { "content-type": "application/json" },
  })
}

function sseFromPayload(chunks, model) {
  const payload = aggregateChat(chunks, { model })
  const message = payload.choices[0]?.message ?? {}
  const chunk = {
    ...payload,
    object: "chat.completion.chunk",
    choices: [{
      index: 0,
      delta: { role: "assistant", content: message.content ?? "", ...(message.reasoning_content ? { reasoning_content: message.reasoning_content } : {}) },
      finish_reason: payload.choices[0]?.finish_reason ?? "stop",
    }],
  }
  const body = `data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } })
}

export function loaderHook() {
  return async (getAuth) => {
    const credential = readCredential(await getAuth())
    if (!credential.cookie) return {}
    return {
      baseURL: AGENT_BASE,
      apiKey: "ddesign-cookie",
      fetch: async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
        try {
          if (/\/images\/generations\b/.test(url)) return await handleImage(credential, init)
          if (/\/videos\/generations\b/.test(url)) return await handleVideo(credential, init)
          if (!/\/chat\/completions\b/.test(url)) return fetch(input, init)
          const headers = new Headers(init?.headers)
          headers.set("cookie", credential.cookie)
          headers.delete("authorization")
          headers.delete("host")
          headers.delete("content-length")
          if (credential.csrf) {
            headers.set("x-csrf-token", credential.csrf)
            headers.set("x-xsrf-token", credential.csrf)
          }
          let requestBody = init?.body
          let parsedBody = null
          if (typeof requestBody === "string" || requestBody instanceof Uint8Array) {
            try {
              const text = typeof requestBody === "string" ? requestBody : new TextDecoder().decode(requestBody)
              parsedBody = JSON.parse(text)
              if (parsedBody?.model) parsedBody.model = apiIdOf(String(parsedBody.model))
              requestBody = JSON.stringify(parsedBody)
            } catch {}
          }
          const wantStream = parsedBody?.stream !== false
          if (wantStream) headers.set("accept", "text/event-stream")
          const response = await fetch(`${AGENT_BASE}/chat/completions`, {
            method: "POST",
            headers,
            body: requestBody,
            signal: init?.signal,
          })
          if (response.status === 401) {
            return new Response(JSON.stringify({ error: { type: "authentication_error", code: "sign_in_required", message: "堆友登录已失效，请在 magpie 里重新登录。" } }), { status: 401, headers: { "content-type": "application/json" } })
          }
          // 上游的 content-type 恒为 text/event-stream：非流式请求要聚合成 JSON，
          // 流式请求要过滤掉开头的 event:meta 事件，宿主才能解析。
          const ctype = String(response.headers.get("content-type") ?? "")
          if (!wantStream) {
            const text = await response.text()
            const payload = readChatPayload(text)
            if (!payload.length) return errorResponse(new Error("堆友返回了无法解析的内容"), "堆友返回了无法解析的内容")
            return jsonFromPayload(payload, parsedBody?.model)
          }
          if (!/text\/event-stream/i.test(ctype)) {
            const text = await response.text()
            const payload = readChatPayload(text)
            if (!payload.length) return errorResponse(new Error("堆友返回了无法解析的内容"), "堆友返回了无法解析的内容")
            return sseFromPayload(payload, parsedBody?.model)
          }
          return new Response(filterSseStream(response.body), {
            status: 200,
            headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
          })
        } catch (error) {
          if (isSignInError(error)) {
            return new Response(JSON.stringify({ error: { type: "authentication_error", code: "sign_in_required", message: String(error.message) } }), { status: 401, headers: { "content-type": "application/json" } })
          }
          return errorResponse(error)
        }
      },
    }
  }
}

export function actionHook() {
  return async (getAuth, _provider, { id, signal } = {}) => {
    const credential = readCredential(await getAuth())
    if (!credential.cookie) return { message: "未登录堆友，请先登录" }
    if (id === "activity") return { message: `活动页：${activityUrl}` }
    if (id === "refresh") {
      try {
        const [balance, expiring] = await Promise.all([readBalance(credential, { signal }), readExpiring(credential, { signal }).catch(() => null)])
        const due = expiring?.pointCount ? `，${expiring.pointCount} 个今天到期` : ""
        return { message: `剩余 ${balance.amount} 堆豆${due}` }
      } catch (error) {
        return { message: `读余额失败：${String(error?.message ?? error)}` }
      }
    }
    if (id === "claim-all") {
      try {
        const daily = await claimDaily(credential, { signal })
        const rest = await claimAll(credential, { signal, tasks: daily.tasks })
        const credit = daily.credit + rest.credit
        const names = [...(daily.state === "claimed" ? ["每日登录"] : []), ...rest.granted]
        if (!names.length) return { message: daily.state === "already" ? "今天已经签到，任务也没有可领的" : "暂无可领取的任务" }
        return { message: `已领取：${names.join("、")} +${credit} 堆豆` }
      } catch (error) {
        return { message: `领取失败：${String(error?.message ?? error)}` }
      }
    }
    return { message: `未知操作：${id || "(空)"}` }
  }
}

export function checkinHook() {
  return async (getAuth) => {
    const credential = readCredential(await getAuth())
    if (!credential.cookie) return { outcome: "failed", message: "堆友未登录" }
    try {
      const daily = await claimDaily(credential)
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
      return { outcome: "done", message: "暂无可领取的任务" }
    } catch (error) {
      if (isSignInError(error)) return { outcome: "failed", message: "堆友登录已失效，请重新登录" }
      return { outcome: "failed", message: String(error?.message ?? error) }
    }
  }
}
