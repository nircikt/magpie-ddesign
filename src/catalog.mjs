// 动态目录：用站点实时 /models 与媒体目录刷新静态表的元数据。
//
// 关键证据（2026-12-20 对 13 个「目录里挂着但静态表标 available:false」的模型逐个 1-token 实测）：
//   全部仍不可调 —— CE-011（无权限）/ CE-001（模型不存在）/ PL-004（资源不足）。
// 结论：/api/agent/v1/models 里出现 ≠ 能调。所以动态目录只做两件事：
//   ① 刷新「已验证可用」模型的元数据（上下文/输出/工具/视觉/推理），静态表兜底；
//   ② 媒体目录刷新免费次数/VIP/提示词上限/上传约束。
// 绝不把未验证的 live 模型直接注册进 chat 列表（注册了只会让 agent 反复失败）。
//
// 想发现新模型：DDESIGN_DISCOVER=1 时对候选做最小 chat 探测，通过的才并入（有成本，默认关）。

import { AGENT_BASE } from "./context.mjs"
import { DesignError, isAbortError } from "./http.mjs"
import { fetcherOf } from "./fetch-impl.mjs"
import { TEXT_MODELS } from "./models.mjs"
import { mediaDirectory, uploadLimitsOf, cookieKeyOf, cacheSet, raceSignal } from "./media.mjs"

const TEXT_TTL_MS = 10 * 60_000
const TEXT_FAIL_TTL_MS = 30_000
const textCache = new Map()
const textInflight = new Map()

/** 实时文本目录（GET /api/agent/v1/models）。缓存 + 失败短 TTL + 单飞，搭车方取消不毒化发起方。 */
export async function liveTextCatalog(credential, { signal } = {}) {
  const key = cookieKeyOf(credential)
  const hit = textCache.get(key)
  if (hit) {
    const ttl = hit.ok ? TEXT_TTL_MS : TEXT_FAIL_TTL_MS
    if (Date.now() - hit.at < ttl) {
      if (hit.ok) return hit.value
      throw hit.error
    }
  }
  if (textInflight.has(key)) return raceSignal(textInflight.get(key).promise, signal)
  const controller = new AbortController()
  const entry = { promise: null }
  const onInitiatorAbort = () => controller.abort()
  if (signal?.aborted) controller.abort()
  else signal?.addEventListener("abort", onInitiatorAbort, { once: true })
  entry.promise = (async () => {
    try {
      const response = await fetcherOf(credential)(`${AGENT_BASE}/models`, {
        method: "GET",
        headers: {
          cookie: credential.cookie,
          accept: "application/json",
          ...(credential.csrf ? { "x-csrf-token": credential.csrf, "x-xsrf-token": credential.csrf } : {}),
        },
        signal: controller.signal,
      })
      const text = await response.text()
      let payload = null
      try { payload = text ? JSON.parse(text) : null } catch { payload = null }
      if (!response.ok || payload?.success === false) {
        throw new DesignError(`实时模型目录返回 ${response.status}`, { code: payload?.code ?? null, status: response.status })
      }
      const list = Array.isArray(payload?.data) ? payload.data : Array.isArray(payload) ? payload : Array.isArray(payload?.data?.list) ? payload.data.list : []
      cacheSet(textCache, key, { at: Date.now(), ok: true, value: list })
      return list
    } catch (error) {
      if (!isAbortError(error)) cacheSet(textCache, key, { at: Date.now(), ok: false, error })
      throw error
    } finally {
      signal?.removeEventListener("abort", onInitiatorAbort)
      if (textInflight.get(key) === entry) textInflight.delete(key)
    }
  })()
  textInflight.set(key, entry)
  return raceSignal(entry.promise, signal)
}

function liveIdOf(entry) {
  return String(entry?.value ?? entry?.id ?? entry?.model ?? entry?.name ?? "").trim()
}

function numOr(value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : fallback
}

/** 用 live 条目刷新静态可用模型的元数据；只改元数据，不改 available/id/name。 */
export function enrichTextModels(live) {
  const byId = new Map()
  for (const entry of Array.isArray(live) ? live : []) {
    const id = liveIdOf(entry)
    if (id) byId.set(id, entry)
  }
  return TEXT_MODELS.filter((model) => model.available).map((model) => {
    const entry = byId.get(model.apiId)
    if (!entry) return { ...model }
    const inputModalities = Array.isArray(entry.inputModalities) ? entry.inputModalities : []
    return {
      ...model,
      context: numOr(entry.maxContextLength, model.context),
      output: numOr(entry.maxOutputLength, model.output),
      tools: typeof entry.toolCall === "boolean" ? entry.toolCall : model.tools,
      vision: inputModalities.length ? inputModalities.includes("image") : model.vision,
      // O1：线上 inputModalities 已声明 video 输入的模型（如 qwen3.8-flash）不再被静态表写死 false。
      videoInput: inputModalities.length ? inputModalities.includes("video") : Boolean(model.videoInput),
      reasoning: typeof entry.reasoning === "boolean" ? entry.reasoning : model.reasoning,
    }
  })
}

/** 媒体目录刷新：免费次数 / VIP / 提示词上限 / 上传约束（按 publicId 对齐静态表）。 */
export async function mediaEnrichment(credential, { signal } = {}) {
  const groups = await mediaDirectory(credential, { signal }).catch(() => null)
  const out = new Map()
  if (!groups) return out
  for (const list of Object.values(groups)) {
    for (const entry of Array.isArray(list) ? list : []) {
      const apiId = String(entry?.publicId ?? entry?.id ?? "")
      if (!apiId) continue
      const freeCount = Number(entry.freeCount)
      out.set(apiId, {
        free: Number.isFinite(freeCount) ? Math.max(0, freeCount) : null,
        vip: typeof entry.isVip === "boolean" ? entry.isVip : null,
        promptMax: numOr(entry.promptMax, null),
        limits: uploadLimitsOf(entry),
      })
    }
  }
  return out
}

/** 最小 chat 探测：只认「真回了 choices」才算可调；CE-001/CE-011/PL-004 一律剔除。 */
async function probeModel(credential, apiId, { signal } = {}) {
  const response = await fetcherOf(credential)(`${AGENT_BASE}/chat/completions`, {
    method: "POST",
    headers: {
      cookie: credential.cookie,
      "content-type": "application/json",
      accept: "application/json",
      ...(credential.csrf ? { "x-csrf-token": credential.csrf, "x-xsrf-token": credential.csrf } : {}),
    },
    body: JSON.stringify({ model: apiId, messages: [{ role: "user", content: "hi" }], max_tokens: 1, stream: false }),
    signal,
  })
  const text = await response.text()
  let payload = null
  try { payload = text ? JSON.parse(text) : null } catch { payload = null }
  if (!response.ok || payload?.success === false) return false
  return Array.isArray(payload?.choices) && payload.choices.length > 0
}

const DISCOVER_TTL_MS = 10 * 60_000
const discoverCache = new Map()

/** DDESIGN_DISCOVER=1 时：对目录里「静态表没有」的候选逐个最小探测，通过的才返回。默认关。 */
export async function discoverTextModels(credential, { signal, environment = process.env } = {}) {
  if (String(environment?.DDESIGN_DISCOVER ?? "") !== "1") return []
  const key = cookieKeyOf(credential)
  const hit = discoverCache.get(key)
  if (hit && Date.now() - hit.at < DISCOVER_TTL_MS) return hit.value
  const live = await liveTextCatalog(credential, { signal }).catch(() => [])
  const known = new Set(TEXT_MODELS.map((model) => model.apiId))
  const candidates = [...new Set(live.map(liveIdOf).filter((id) => id && !known.has(id)))]
  const verified = []
  for (const apiId of candidates) {
    if (signal?.aborted) break
    let ok = false
    try { ok = await probeModel(credential, apiId, { signal }) } catch { ok = false }
    if (ok) {
      const entry = live.find((item) => liveIdOf(item) === apiId) ?? {}
      verified.push({
        apiId,
        name: String(entry.label ?? apiId),
        context: numOr(entry.maxContextLength, 128000),
        output: numOr(entry.maxOutputLength, 8192),
        reasoning: Boolean(entry.reasoning),
        tools: Boolean(entry.toolCall),
        vision: Array.isArray(entry.inputModalities) ? entry.inputModalities.includes("image") : false,
        videoInput: Array.isArray(entry.inputModalities) ? entry.inputModalities.includes("video") : false,
        costIn: null,
        costOut: null,
        tag: "新发现",
        available: true,
      })
    }
  }
  cacheSet(discoverCache, key, { at: Date.now(), ok: true, value: verified })
  return verified
}
