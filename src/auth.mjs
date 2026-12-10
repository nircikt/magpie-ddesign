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
import { uploadAssets } from "./asset.mjs"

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
  // 凭据必须放顶层 key（宿主据此生成可移除的密钥卡片）；type 最后写，防被 recordOf 覆盖
  return {
    accountId,
    key: cookies.cookie,
    metadata: {
      cookie: cookies.cookie,
      csrf: cookies.csrf,
      username,
      nickname: username,
      userId: String(user?.userId ?? ""),
      pointAccountId: String(user?.pointAccountId ?? ""),
      avatar: String(user?.avatar ?? ""),
    },
    type: "success",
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
          return { ...success, key: cookie, metadata: { ...success.metadata, csrf } }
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

const USAGE_OK_TTL_MS = 60_000
const USAGE_FAIL_TTL_MS = 5_000
const usageCache = new Map()

export function usageHook() {
  return async (getAuth) => {
    const credential = readCredential(await getAuth())
    if (!credential.cookie) return { error: "未登录堆友", signIn: "none" }
    const cacheKey = credential.cookie.slice(-32)
    const hit = usageCache.get(cacheKey)
    if (hit && Date.now() - hit.at < (hit.ok ? USAGE_OK_TTL_MS : USAGE_FAIL_TTL_MS)) return hit.value
    try {
      const [balance, user, tasks, expiring, recent] = await Promise.all([
        readBalance(credential),
        readUser(credential).catch(() => null),
        readTasks(credential).catch(() => null),
        readExpiring(credential).catch(() => null),
        readRecent(credential).catch(() => null),
      ])
      const dueToday = expiring?.pointCount ?? (recent?.pointExpireDate && Date.parse(recent.pointExpireDate) - Date.now() < 24 * 3600_000 ? recent.pointCount : null)
      // 堆豆是钱包余额，站点没有"总额度"：不给 used（0 会被宿主当已用尽），只给 display/balance
      const windows = [
        {
          name: "堆豆",
          amount: balance.amount,
          balance: balance.amount,
          unit: "堆豆",
          display: `剩余 ${balance.amount} 堆豆`,
          aside: true,
        },
        ...(dueToday != null ? [{ name: "今日到期", display: `${dueToday} 个今天到期`, aside: true }] : []),
        ...(tasks ? [{
          name: "任务",
          display: `可领 ${tasks.filter((task) => !task.finished && task.taskType !== "EVERYDAY").length} / ${tasks.length} 个`,
          aside: true,
        }] : []),
      ]
      const value = {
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
      usageCache.set(cacheKey, { at: Date.now(), ok: true, value })
      return value
    } catch (error) {
      const value = isSignInError(error)
        ? { error: "堆友登录已失效，请重新登录", signIn: "expired" }
        : { error: String(error?.message ?? error) }
      usageCache.set(cacheKey, { at: Date.now(), ok: false, value })
      return value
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

/** 从请求体里收集参考素材：兼容 OpenAI 图片接口与本站习惯的字段名。 */
export function refSourcesOf(body) {
  const pick = (value) => (Array.isArray(value) ? value : value == null || value === "" ? [] : [value])
  return {
    images: [...pick(body?.image), ...pick(body?.image_url), ...pick(body?.images), ...pick(body?.reference_images), ...pick(body?.init_image)],
    videos: [...pick(body?.reference_videos), ...pick(body?.video), ...pick(body?.ref_video)],
  }
}

/** 宿主会把带图的请求改成 multipart（/images/edits），这里两种体都吃。 */
export async function parseMediaRequest(init) {
  const raw = init?.body
  let headerType = ""
  try {
    headerType = String(new Headers(init?.headers).get("content-type") ?? "")
  } catch {}
  if (raw == null) return { body: {}, files: [] }
  if (typeof raw === "string") {
    try { return { body: JSON.parse(raw), files: [] } } catch { return { body: {}, files: [] } }
  }
  if (raw instanceof Uint8Array) {
    try { return { body: JSON.parse(new TextDecoder().decode(raw)), files: [] } } catch {}
  }
  try {
    const form = await new Response(raw, { headers: { "content-type": headerType || "multipart/form-data" } }).formData()
    const pickStrings = (...names) => names.flatMap((name) => form.getAll(name)).filter((value) => typeof value === "string" && value)
    const strOf = (name) => {
      const value = form.get(name)
      return typeof value === "string" && value ? value : undefined
    }
    const files = [...form.getAll("image"), ...form.getAll("image[]"), ...form.getAll("images"), ...form.getAll("file")]
      .filter((value) => value && typeof value !== "string" && typeof value.arrayBuffer === "function")
    return {
      body: {
        prompt: strOf("prompt") ?? strOf("input"),
        model: strOf("model"),
        n: strOf("n"),
        size: strOf("size"),
        ratio: strOf("ratio"),
        clarity: strOf("clarity"),
        duration: strOf("duration"),
        image: pickStrings("image_url", "image_urls"),
        reference_images: pickStrings("reference_images"),
      },
      files,
    }
  } catch {
    return { body: {}, files: [] }
  }
}

/** 把 multipart 里的文件转成上传层能吃的形式（字节 + 带扩展的文件名）。 */
export async function filesToSources(files) {
  const out = []
  for (let index = 0; index < files.length; index += 1) {
    const file = files[index]
    if (!file?.arrayBuffer) continue
    const bytes = Buffer.from(await file.arrayBuffer())
    const type = String(file.type ?? "")
    const ext = /png/i.test(type) ? "png" : /jpe?g/i.test(type) ? "jpg" : /webp/i.test(type) ? "webp" : /mp4/i.test(type) ? "mp4" : /mov/i.test(type) ? "mov" : "png"
    const name = file.name && /\.[a-z0-9]+$/i.test(file.name) ? file.name : `reference-${index + 1}.${ext}`
    out.push({ bytes, name })
  }
  return out
}

async function handleImage(credential, init) {
  const { body, files } = await parseMediaRequest(init)
  if (!body.prompt) return new Response(JSON.stringify({ error: { type: "invalid_request", message: "prompt 必填" } }), { status: 400, headers: { "content-type": "application/json" } })
  const apiId = apiIdOf(body.model ?? "")
  const { images } = refSourcesOf(body)
  const sources = [...images, ...(await filesToSources(files))]
  const refs = sources.length ? await uploadAssets(credential, sources, { prefix: "ref", signal: init?.signal }) : []
  const task = await createImage(credential, {
    apiId,
    model: String(body.model ?? ""),
    prompt: String(body.prompt),
    n: Number(body.n ?? 1),
    size: body.size,
    ratio: body.ratio,
    clarity: body.clarity,
    refs: refs.map((item) => item.fileId),
    signal: init?.signal,
  })
  const status = await waitForTask(credential, task.publicId, { intervalMs: 2000, timeoutMs: 600000, signal: init?.signal })
  return mediaResult(status.works, { cost: status.costPoint, params: task.params, refs: refs.length })
}

async function handleVideo(credential, init) {
  const { body, files } = await parseMediaRequest(init)
  if (!body.prompt) return new Response(JSON.stringify({ error: { type: "invalid_request", message: "prompt 必填" } }), { status: 400, headers: { "content-type": "application/json" } })
  const apiId = apiIdOf(body.model ?? "")
  const { images, videos } = refSourcesOf(body)
  const fileSources = await filesToSources(files)
  // 宿主用 /images/edits 那种 multipart 体时，第一个文件就是首帧
  const firstFromFiles = fileSources.length ? fileSources[0] : null
  const firstSource = body.first_frame_image ?? body.image ?? body.image_url ?? firstFromFiles ?? null
  const lastSource = body.last_frame_image ?? null
  const rest = [
    ...images.filter((item) => item !== firstSource),
    ...videos,
    ...fileSources.slice(firstFromFiles ? 1 : 0),
  ]
  const [first] = firstSource ? await uploadAssets(credential, [firstSource], { prefix: "first-frame", signal: init?.signal }) : []
  const [last] = lastSource ? await uploadAssets(credential, [lastSource], { prefix: "last-frame", signal: init?.signal }) : []
  const refs = rest.length ? await uploadAssets(credential, rest, { prefix: "ref", signal: init?.signal }) : []
  const task = await createVideo(credential, {
    apiId,
    model: String(body.model ?? ""),
    prompt: String(body.prompt),
    duration: Number(body.duration ?? body.seconds ?? 5),
    size: body.size,
    ratio: body.ratio,
    clarity: body.clarity,
    refs: refs.map((item) => item.fileId),
    firstFrame: first?.fileId,
    lastFrame: last?.fileId,
    signal: init?.signal,
  })
  const status = await waitForTask(credential, task.publicId, { intervalMs: 3000, timeoutMs: 900000, signal: init?.signal })
  return mediaResult(status.works, { cost: status.costPoint, params: task.params, refs: refs.length + (first ? 1 : 0) + (last ? 1 : 0) })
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
          if (/\/images\/(generations|edits)\b/.test(url)) return await handleImage(credential, init)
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
          let requestedModel = ""
          if (typeof requestBody === "string" || requestBody instanceof Uint8Array) {
            try {
              const text = typeof requestBody === "string" ? requestBody : new TextDecoder().decode(requestBody)
              parsedBody = JSON.parse(text)
              if (parsedBody?.model) {
                requestedModel = String(parsedBody.model)
                parsedBody.model = apiIdOf(requestedModel)
              }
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
            return jsonFromPayload(payload, requestedModel || parsedBody?.model)
          }
          if (!/text\/event-stream/i.test(ctype)) {
            const text = await response.text()
            const payload = readChatPayload(text)
            if (!payload.length) return errorResponse(new Error("堆友返回了无法解析的内容"), "堆友返回了无法解析的内容")
            return sseFromPayload(payload, requestedModel || parsedBody?.model)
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
