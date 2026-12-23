// 图片 / 视频生成：走站点自己的 integrateGenerate，轮询 records/detail。
// 模型目录来自 /v1/aigc/model/listIntegrateModel/new，带尺寸约束（whConfig）。

import { createHash } from "node:crypto"
import { API } from "./context.mjs"
import { DesignError, request, isAbortError, isSignInError } from "./http.mjs"
import { MEDIA_BY_API_ID, MEDIA_MODELS, bareModelName } from "./models.mjs"

export const IMAGE_RATIOS = ["16_9", "4_3", "3_2", "1_1", "2_3", "3_4", "9_16"]

// 站点只用 SUCCEED/FINISHED，但近义词和大小写一变就永不完成，这里放宽。
// state 与 status 共用同一组成员（audit-149 B4：原先四常量两两重复）。
const DONE_WORDS = ["FINISHED", "SUCCESS", "SUCCEED", "SUCCEEDED", "COMPLETED", "DONE"]
const FAILED_WORDS = ["FAIL", "FAILED", "ERROR", "CANCEL", "CANCELED", "CANCELLED", "REJECT", "REJECTED", "STOP", "STOPPED", "KILLED", "TIMEOUT"]
const upper = (value) => String(value ?? "").trim().toUpperCase()

/** 表格里常见的 size 写法 -> {width,height}；兼容 "1024x1024"、"1024*1024"、"1024X1024"、全角 "１０２４ｘ１０２４"。 */
export function parseSize(size) {
  // NFKC 先把全角数字/ｘ 归一成 ASCII，否则正则 \d 不认全角，size 提示被静默丢弃（audit-133）
  const match = /^\s*(\d{2,5})\s*[x*X×]\s*(\d{2,5})\s*$/.exec(String(size ?? "").normalize("NFKC"))
  return match ? { width: Number(match[1]), height: Number(match[2]) } : {}
}

/** 把 {width,height} 映射回站点接受的 clarity + ratio；对不上就用最接近的比例。 */
export function ratioOf({ width, height } = {}) {
  const w = Number(width)
  const h = Number(height)
  if (!w || !h) return null
  const target = w / h
  let best = null
  let bestDiff = Infinity
  for (const ratio of IMAGE_RATIOS) {
    const [a, b] = ratio.split("_").map(Number)
    const diff = Math.abs(a / b - target)
    if (diff < bestDiff) {
      bestDiff = diff
      best = ratio
    }
  }
  return best
}

export function clarityOf({ width, height } = {}) {
  const longest = Math.max(Number(width) || 0, Number(height) || 0)
  if (longest >= 3000) return "4K"
  if (longest >= 1800) return "2K"
  return "1K"
}

/** 视频 size 映射清晰度：按短边（"P" 语义）落 480P/720P/1080P。
 *  图片 clarityOf 用长边推 1K/2K/4K，视频不能复用——1920x1080 曾被静默降 720P（audit-149 A3）。 */
export function videoClarityOf({ width, height } = {}) {
  const short = Math.min(Number(width) || 0, Number(height) || 0)
  if (!short) return null
  if (short >= 1080) return "1080P"
  if (short >= 720) return "720P"
  return "480P"
}

function constraintOf(model) {
  const raw = model?.modelConstraints?.[0] ?? model?.modelConstraints ?? model?.modelConstraint
  const parsed = typeof raw === "string" ? safeParse(raw) : raw
  const list = Array.isArray(parsed) ? parsed : [parsed]
  for (const entry of list) {
    const config = entry?.imageGenConstraint?.extra?.whConfig
    if (config) return config
  }
  return null
}

function safeParse(text) {
  try { return JSON.parse(text) } catch { return null }
}

export function resolveImageSize(model, { clarity = "1K", ratio = "1_1", hasReference = false } = {}) {
  const config = constraintOf(model)
  if (!config) return null
  const primary = hasReference ? "image" : "text"
  const secondary = hasReference ? "text" : "image"
  const table = config?.[primary]?.[clarity] ?? config?.[secondary]?.[clarity]
  const size = table?.[ratio]
  return size?.width && size?.height ? { width: size.width, height: size.height } : null
}

export function normalizeWorks(item) {
  const key = item?.fileWaterId || item?.fileId || null
  return {
    url: key ? (/^https?:\/\//.test(key) ? key : assetUrl(key)) : null,
    cover: item?.videoCover ? assetUrl(item.videoCover) : null,
    width: item?.width ?? null,
    height: item?.height ?? null,
    duration: item?.videoBizInfo?.duration ?? null,
    state: item?.state ?? null,
  }
}

export function assetUrl(key) {
  if (!key) return null
  if (/^https?:\/\//.test(key)) return key
  return `https://d.design/api/asset/preview?key=${encodeURIComponent(key)}&type=HD`
}

export function normalizeTask(record) {
  // 空数组也回退下一字段：worksItems:[] 不该屏蔽 results 里的真产物（audit-129 P3-6）
  const rawWorks = [record?.worksItems, record?.results, record?.works].find((item) => Array.isArray(item) && item.length) ?? []
  const works = (Array.isArray(rawWorks) ? rawWorks : []).map(normalizeWorks).filter((item) => item.url)
  const state = upper(record?.state)
  const status = upper(record?.status)
  const failed = FAILED_WORDS.includes(state) || FAILED_WORDS.includes(status)
  const doneFlags = [state ? DONE_WORDS.includes(state) : null, status ? DONE_WORDS.includes(status) : null].filter((flag) => flag !== null)
  return {
    publicId: record?.publicId ?? null,
    state: record?.state ?? null,
    status: record?.status ?? null,
    // 站点偶尔只给其中一个字段；只要已知字段都指向完成就算完成，缺字段不再永远轮询到超时
    done: !failed && doneFlags.length > 0 && doneFlags.every(Boolean),
    failed,
    costPoint: record?.costPoint ?? null,
    works,
  }
}

export async function listMediaModels(credential, { signal } = {}) {
  return request(credential, API.mediaModels, { method: "POST", body: { genType: "", pageNo: 1, pageSize: 200 }, signal })
}

// 目录是每张生成图都要用到的前置请求，缓存 5 分钟：连续出图不再每次多打一次全量目录。
const DIRECTORY_TTL_MS = 5 * 60_000
const DIRECTORY_FAIL_TTL_MS = 30_000
const CACHE_MAX_ENTRIES = 32
const directoryCache = new Map()
// 并发同 cookie 出图共享同一个在途目录请求，避免缓存写入前各打一次全量目录（audit-147 P3-5）。
const directoryInflight = new Map()

/** 有界缓存：多账号长跑不能让 Map 无限增长（audit-24 D22）。 */
export function cacheSet(map, key, value, max = CACHE_MAX_ENTRIES) {
  if (map.has(key)) map.delete(key)
  map.set(key, value)
  while (map.size > max) map.delete(map.keys().next().value)
}

/** 等待共享 promise，但自己的取消只影响自己：不写失败缓存、不取消发起方的上游请求。 */
export function raceSignal(promise, signal) {
  if (!signal) return promise
  if (signal.aborted) return Promise.reject(new DesignError("请求已取消", { code: "ABORTED" }))
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(new DesignError("请求已取消", { code: "ABORTED" }))
    signal.addEventListener("abort", onAbort, { once: true })
    promise.then(
      (value) => { signal.removeEventListener("abort", onAbort); resolve(value) },
      (error) => { signal.removeEventListener("abort", onAbort); reject(error) },
    )
  })
}

export function cookieKeyOf(credential) {
  const cookie = String(credential?.cookie ?? "")
  return cookie ? createHash("sha256").update(cookie).digest("hex").slice(0, 16) : ""
}

export async function mediaDirectory(credential, { signal, force = false } = {}) {
  // 全 cookie 指纹做键：尾 32 字符碰撞的两个账号不能共用目录缓存。
  const key = cookieKeyOf(credential)
  const hit = directoryCache.get(key)
  if (!force && hit) {
    const ttl = hit.ok ? DIRECTORY_TTL_MS : DIRECTORY_FAIL_TTL_MS
    if (Date.now() - hit.at < ttl) {
      if (hit.ok) return hit.value
      throw hit.error
    }
  }
  if (!force && directoryInflight.has(key)) return raceSignal(directoryInflight.get(key).promise, signal)
  // 发起方用独立 controller：搭车方取消不会毒化共享请求（audit-24 D7）。
  const controller = new AbortController()
  const entry = { controller, promise: null }
  const onInitiatorAbort = () => controller.abort()
  if (signal?.aborted) controller.abort()
  else signal?.addEventListener("abort", onInitiatorAbort, { once: true })
  entry.promise = (async () => {
    try {
      const value = await listMediaModels(credential, { signal: controller.signal })
      cacheSet(directoryCache, key, { at: Date.now(), ok: true, value })
      return value
    } catch (error) {
      // 取消不算目录失败：不写失败缓存，下一次重新发起。
      if (!isAbortError(error)) cacheSet(directoryCache, key, { at: Date.now(), ok: false, error })
      throw error
    } finally {
      signal?.removeEventListener("abort", onInitiatorAbort)
      if (directoryInflight.get(key) === entry) directoryInflight.delete(key)
    }
  })()
  directoryInflight.set(key, entry)
  return raceSignal(entry.promise, signal)
}

/** 比例：在合法值里找与目标比例最接近的那个。 */
export function pickRatio(allowed, wanted) {
  const list = Array.isArray(allowed) ? allowed : []
  // 归一分隔符：OpenAI 客户端常传 9:16 / 9/16 / 9x16，只认下划线会把竖屏解析成 NaN→list[0] 横屏，
  // 静默出错误方向（audit-129）。NFKC 再收口全角 ９：１６/９／１６/９ｘ１６（Number("９")=NaN，audit-133）；
  // 与 parseSize 接受 x*X× 口径对齐；空串回退默认而非 list[0]。
  const text = String(wanted ?? "").normalize("NFKC").trim().replace(/[:/xX×]/g, "_")
  if (!list.length) return text || "1_1"
  if (list.includes(text)) return text
  const [tw, th] = text.split("_").map(Number)
  if (!tw || !th) return list[0]
  const target = tw / th
  let best = list[0]
  let diff = Infinity
  for (const item of list) {
    const [w, h] = String(item).split("_").map(Number)
    if (!w || !h) continue
    const delta = Math.abs(w / h - target)
    if (delta < diff) { diff = delta; best = item }
  }
  return best
}

const CLARITY_ORDER = ["480P", "720P", "768P", "1080P", "1K", "2K", "4K"]

/** 清晰度：在合法值里找数值最接近的（1K/2K/4K 与 480P/720P/1080P 各自成序列）。 */
export function pickClarity(allowed, wanted) {
  const list = Array.isArray(allowed) ? allowed.filter(Boolean) : []
  // NFKC 归一全角 ２Ｋ/１０８０Ｐ，否则 rank=-1 静默落 list[0] 给错档位（audit-133）
  const text = String(wanted ?? "").normalize("NFKC").trim()
  if (!list.length) return text || "1K"
  if (list.includes(text)) return text
  const rank = (value) => CLARITY_ORDER.indexOf(String(value).toUpperCase())
  const target = rank(text)
  if (target < 0) return list[0]
  let best = list[0]
  let diff = Infinity
  for (const item of list) {
    const delta = Math.abs(rank(item) - target)
    if (delta < diff) { diff = delta; best = item }
  }
  return best
}

/** 张数：夹到厂商允许的集合里（Qwen-Image 允许 1-4，自由灵感 1/2/4/8）。 */
export function pickCount(allowed, wanted) {
  const list = (Array.isArray(allowed) ? allowed : []).map(Number).filter((n) => Number.isFinite(n) && n > 0)
  // NFKC 归一全角数字 "２"→2，否则 Number=NaN 静默落 1 少给张数（audit-133）
  // 向下取整再夹：2.7 张绝不能向上取成 3 张（多一张就多扣一份钱，audit-24 D10）
  const value = Math.max(1, Math.floor(Number(String(wanted ?? "").normalize("NFKC")) || 1))
  if (!list.length) return Math.min(4, value)
  if (list.includes(value)) return value
  const lower = list.filter((item) => item <= value)
  return lower.length ? Math.max(...lower) : Math.min(...list)
}

/** 时长：夹到厂商允许的集合里，取不超过目标的最大值。 */
export function pickDuration(allowed, wanted, fallback = 5) {
  const list = (Array.isArray(allowed) ? allowed : []).map(Number).filter((n) => Number.isFinite(n) && n > 0)
  // NFKC 归一全角数字 "１０"→10，否则 Number=NaN 静默落 fallback 给错时长（audit-133）
  const value = Number(String(wanted ?? "").normalize("NFKC")) || fallback
  if (!list.length) return Math.max(1, Math.min(30, value))
  if (list.includes(value)) return value
  const lower = list.filter((item) => item <= value)
  return lower.length ? Math.max(...lower) : Math.min(...list)
}

export function findMediaModel(groups, apiId) {
  for (const list of Object.values(groups ?? {})) {
    const found = (Array.isArray(list) ? list : []).find((model) => model.publicId === apiId || model.id === apiId)
    if (found) return found
  }
  return null
}

/** 从目录条目里取上传规则（image/video 各自的 formats / maxSizeMb / maxCount）。 */
export function uploadRulesOf(modelMeta) {
  const raw = modelMeta?.modelConstraints ?? modelMeta?.modelConstraint
  let parsed = typeof raw === "string" ? safeParse(raw) : raw
  // 站点给的是 JSON 串（或已解析的数组/单对象）：统一成条目列表，再收集全部 image/video 规则。
  if (parsed && !Array.isArray(parsed) && typeof parsed === "object" && (parsed.videoGenConstraint || parsed.imageGenConstraint)) parsed = [parsed]
  const list = Array.isArray(parsed) ? parsed : [parsed]
  const rules = []
  for (const item of list) {
    const entry = typeof item === "string" ? safeParse(item) : item
    for (const key of ["videoGenConstraint", "imageGenConstraint"]) {
      const found = entry?.[key]?.refUploadConfig?.uploadRules
      if (Array.isArray(found)) rules.push(...found)
    }
  }
  return rules
}

/** 多规则取最严（最小上限），避免按宽松规则传上去、按严格规则被拒留下孤儿素材。 */
export function uploadLimitsOf(modelMeta) {
  const rules = uploadRulesOf(modelMeta)
  let totalCount = null
  let totalMb = null
  const pick = (kind) => {
    let formats = null
    let maxSizeMb = null
    let maxCount = null
    for (const rule of rules) {
      const cfg = kind === "video" ? rule?.uploadVideoConfig : rule?.uploadImageConfig
      if (!cfg) continue
      if (Array.isArray(cfg.formats) && cfg.formats.length) {
        formats = [...new Set([...(formats ?? []), ...cfg.formats.map((f) => String(f).toLowerCase())])]
      }
      const size = Number(cfg.maxSizeMb)
      if (Number.isFinite(size) && size > 0) maxSizeMb = maxSizeMb == null ? size : Math.min(maxSizeMb, size)
      const count = Number(cfg.maxCount)
      if (Number.isFinite(count) && count >= 0) maxCount = maxCount == null ? count : Math.min(maxCount, count)
      const allCount = Number(cfg.maxTotalCount)
      if (Number.isFinite(allCount) && allCount >= 0) totalCount = totalCount == null ? allCount : Math.min(totalCount, allCount)
      const allMb = Number(cfg.maxTotalMb ?? cfg.maxTotalSizeMb)
      if (Number.isFinite(allMb) && allMb > 0) totalMb = totalMb == null ? allMb : Math.min(totalMb, allMb)
    }
    return { formats, maxSizeMb, maxCount }
  }
  const image = pick("image")
  const video = pick("video")
  return { image, video, total: { maxCount: totalCount, maxMb: totalMb } }
}

/** 生成前的上传约束：目录拿不到就返回 null（回退全局白名单，不阻塞生成）。 */
export async function mediaUploadLimits(credential, apiId, { signal } = {}) {
  const groups = await mediaDirectory(credential, { signal }).catch(() => null)
  const meta = groups ? findMediaModel(groups, apiId) : null
  return meta ? uploadLimitsOf(meta) : null
}

/** 目录拿不到尺寸表时的兜底：按清晰度基准 + 比例推算，保证 width/height 与 clarity 不打架。 */
export function estimateSize(clarity, ratio) {
  const base = { "480P": 854, "720P": 1280, "768P": 1366, "1080P": 1920, "1K": 1024, "2K": 2048, "4K": 4096 }[String(clarity ?? "").toUpperCase()]
  if (!base) return null
  const [w, h] = String(ratio ?? "1_1").split("_").map(Number)
  if (!w || !h) return { width: base, height: base }
  const short = Math.round((base * Math.min(w, h)) / Math.max(w, h))
  return w >= h ? { width: base, height: short } : { width: short, height: base }
}

/**
 * 按模型定位表项：同一个 apiId 会同时有 I2V/V2V 两个变体，只能靠名字区分。
 * 宿主传进来的是**展示 id**（`HappyWan (I2V)`），而免费模型的 `name` 带「· 免费N次」后缀，
 * 所以必须 id 优先、name 其次、前缀兜底——顺序反了会让 7 条免费 I2V 全落到 V2V 规格。
 */
export function specOf(apiId, modelName) {
  // 与 modelKnown/apiIdOf 同款剥「· 免费N次」（含全角数字）：不剥的话全角/多位数后缀名
  // 精确与前缀匹配全落空，双变体 apiId 兜底首条=V2V，7 条免费 I2V 被误判（audit-115 P2-1）
  const wanted = bareModelName(String(modelName ?? "").replace(/^[^/]*\//, ""))
  if (wanted) {
    const byId = MEDIA_MODELS.find((item) => item.id === wanted)
    if (byId) return byId
    const byName = MEDIA_MODELS.find((item) => item.name === wanted)
    if (byName) return byName
    const loose = MEDIA_MODELS.find((item) => item.apiId === apiId && (item.name.startsWith(wanted) || wanted.startsWith(item.name)))
    if (loose) return loose
  }
  return MEDIA_BY_API_ID.get(apiId) ?? null
}

/** 站点目录里的 promptMax / uploadMax 是硬上限，超了就是 400 + 白扣额度，提前挡掉。 */
function checkedPrompt(spec, prompt) {
  const text = String(prompt ?? "")
  const max = Number(spec?.promptMax)
  if (Number.isFinite(max) && max > 0 && text.length > max) {
    throw new DesignError(`提示词最多 ${max} 字，收到 ${text.length} 字`, { code: "PROMPT_TOO_LONG", status: 400 })
  }
  return text
}

/**
 * 出图前的纯校验：提示词、必填参考图、参考图上限。
 * 上传素材之前先跑一遍，避免「必失败的单」先把 N 张图传到站点再 400。
 */
export function checkImageInput({ apiId, model, prompt, refCount = 0 } = {}) {
  const spec = specOf(apiId, model)
  const text = checkedPrompt(spec, prompt)
  const count = Math.max(0, Number(refCount) || 0)
  if (spec?.uploadRequired && count === 0) {
    throw new DesignError("这个图片模型必须传参考图（image / images）", { code: "MISSING_REFERENCE", status: 400 })
  }
  const imageCap = Number(spec?.uploadMax)
  if (Number.isFinite(imageCap) && imageCap >= 0 && count > imageCap) {
    throw new DesignError(`这个模型最多带 ${imageCap} 张参考图，收到 ${count} 张`, { code: "TOO_MANY_REFERENCES", status: 400 })
  }
  return { spec, text }
}

/**
 * 出视频前的纯校验：提示词、首/尾帧、参考图/视频上限。
 * I2V 只有在目录明确要求首帧（firstFrame === true）时才强制；
 * 目录标了 firstFrame:false 的 I2V 变体（Seedance 2.5 / 海螺2.3）按纯提示词生成，
 * 否则它们会同时命中「缺首帧」和「不支持首帧」，永远发不出去。
 */
export function checkVideoInput({ apiId, model, prompt, imageCount = 0, videoCount = 0, hasFirstFrame = false, hasLastFrame = false } = {}) {
  const spec = specOf(apiId, model)
  const text = checkedPrompt(spec, prompt)
  const images = Math.max(0, Number(imageCount) || 0)
  const videos = Math.max(0, Number(videoCount) || 0)
  // 先判「模型支不支持」，再判「配对/必填」：V2V 只传尾帧应报 UNSUPPORTED_LAST_FRAME，
  // 而不是引导用户去补一张模型根本不支持的首帧。
  if (hasFirstFrame && spec?.firstFrame === false) throw new DesignError("这个模型不支持首帧图", { code: "UNSUPPORTED_FIRST_FRAME", status: 400 })
  if (hasLastFrame && spec?.lastFrame === false) throw new DesignError("这个模型不支持尾帧图", { code: "UNSUPPORTED_LAST_FRAME", status: 400 })
  if (spec?.group === "I2V" && spec.firstFrame === true && !hasFirstFrame) {
    throw new DesignError("这个模型要先传首帧图（image / first_frame_image）", { code: "MISSING_FIRST_FRAME", status: 400 })
  }
  if (hasLastFrame && !hasFirstFrame) throw new DesignError("尾帧必须和首帧一起传", { code: "MISSING_FIRST_FRAME", status: 400 })
  const imageCap = Number.isFinite(spec?.refImageMax) ? spec.refImageMax : 4
  const videoCap = Number.isFinite(spec?.refVideoMax) ? spec.refVideoMax : 4
  if (images > imageCap) {
    throw new DesignError(`这个模型最多带 ${imageCap} 张参考图，收到 ${images} 张`, { code: "TOO_MANY_REFERENCES", status: 400 })
  }
  if (videos > videoCap) {
    throw new DesignError(`这个模型最多带 ${videoCap} 个参考视频，收到 ${videos} 个`, { code: "TOO_MANY_REFERENCES", status: 400 })
  }
  return { spec, text }
}

/** 建单 POST 超时：任务可能已提交（堆豆可能已扣），转非重试语义，防宿主重发整单重复扣豆（audit-149 A7）。
 *  连接层 NETWORK 错误（请求大概率没发出）维持原样可重试；只有 TIMEOUT（已发出无响应）才歧义。 */
function asSubmitError(error) {
  if (error instanceof DesignError && error.code === "TIMEOUT") {
    return new DesignError("建单请求超时，任务可能已提交；请勿直接重试以免重复扣豆，先查生成历史确认", { code: "SUBMIT_TIMEOUT", status: 504, payload: error.payload })
  }
  return error
}

/**
 * 出图。refs 是已上传的站内 fileId（参考图/图生图），走 picFiles 字段。
 * 尺寸、比例、清晰度、张数都按该模型自己的 allowedValues 纠偏，避免请求非法值被上游拒。
 */
export async function createImage(credential, { apiId, model, prompt, n = 1, size, ratio, clarity, refs = [], signal } = {}) {
  const refList = Array.isArray(refs) ? refs : []
  const { spec, text } = checkImageInput({ apiId, model, prompt, refCount: refList.length })
  const groups = await mediaDirectory(credential, { signal }).catch(() => null)
  const modelMeta = groups ? findMediaModel(groups, apiId) : null
  const parsed = parseSize(size)
  // 空串/空白串视为「未提供」：?? 不覆盖 ""，直接传会让 pickRatio/pickClarity 落 list[0]
  // （图片比例静默变 16_9、视频清晰度静默降 480P），而非调用方默认值（audit-141 P3-2）。
  const ratioWanted = String(ratio ?? "").trim() || undefined
  const clarityWanted = String(clarity ?? "").trim() || undefined
  const chosenRatio = pickRatio(spec?.ratios, ratioWanted ?? ratioOf(parsed) ?? "1_1")
  const chosenClarity = pickClarity(spec?.resolutions, clarityWanted ?? (parsed.width ? clarityOf(parsed) : "1K"))
  const count = pickCount(spec?.genCounts, n)
  const withRef = refList.length > 0
  const resolved = modelMeta ? resolveImageSize(modelMeta, { clarity: chosenClarity, ratio: chosenRatio, hasReference: withRef }) : null
  // 模型自己报了分辨率表就以它为准（标准图片模型只有 2K，传 4096 会被拒）
  const constrained = (spec?.resolutions?.length ?? 0) > 0
  const dims = resolved?.width
    ? resolved
    : constrained || !parsed.width
      ? estimateSize(chosenClarity, chosenRatio) ?? parsed
      : parsed
  if (!dims.width) throw new DesignError("这个图片模型没有可用的尺寸约束，请传 size=1024x1024", { code: "MISSING_SIZE" })
  const body = {
    modelId: apiId,
    workType: "image",
    prompts: text,
    clarity: chosenClarity,
    ratio: chosenRatio,
    picNum: count,
    width: dims.width,
    height: dims.height,
    generateMode: "INTELLIGENT",
  }
  if (withRef) body.picFiles = refList.map((fileId) => ({ fileId }))
  const data = await request(credential, API.generateImage, {
    method: "POST",
    body,
    signal,
    retries: 0,
    timeoutMs: 60_000,
  }).catch((error) => { throw asSubmitError(error) })
  if (!data?.publicId) throw new DesignError("堆友没有返回任务 id，可能被风控拦下了", { code: "NO_PUBLIC_ID", status: 502, payload: data })
  return { publicId: data?.publicId ?? null, params: { ratio: chosenRatio, clarity: chosenClarity, count, width: dims.width, height: dims.height, refs: refList.length }, raw: data }
}

/**
 * 生成视频。firstFrame/lastFrame 是站内 fileId；refs 是同组的参考图/参考视频 fileId。
 * videoGenerateType 按模型分组（I2V / V2V），无素材的纯文生视频省略该字段（站点默认 T2V）。
 */
export async function createVideo(credential, { apiId, model, prompt, duration = 5, size, ratio, clarity, refs = [], imageRefs, videoRefs, firstFrame, lastFrame, enableAudio = false, enableMultiShots = false, signal } = {}) {
  const imageList = Array.isArray(imageRefs) ? imageRefs : Array.isArray(refs) ? refs : []
  const videoList = Array.isArray(videoRefs) ? videoRefs : []
  const { spec, text } = checkVideoInput({
    apiId,
    model,
    prompt,
    imageCount: imageList.length,
    videoCount: videoList.length,
    hasFirstFrame: Boolean(firstFrame),
    hasLastFrame: Boolean(lastFrame),
  })
  const parsed = parseSize(size)
  // 空串/空白串视为「未提供」，让 ?? 默认值生效（视频默认 16_9 / 720P），不落 list[0]（audit-141 P3-2）。
  const ratioWanted = String(ratio ?? "").trim() || undefined
  const clarityWanted = String(clarity ?? "").trim() || undefined
  const chosenRatio = pickRatio(spec?.ratios, ratioWanted ?? ratioOf(parsed) ?? "16_9")
  const chosenClarity = pickClarity(spec?.resolutions, clarityWanted ?? videoClarityOf(parsed) ?? "720P")
  const chosenDuration = pickDuration(spec?.durations, duration, 5)
  const body = {
    modelId: apiId,
    workType: "video",
    prompt: text,
    clarity: chosenClarity,
    duration: chosenDuration,
    ratio: chosenRatio,
    enableAudio: Boolean(enableAudio),
    enableMultiShots: Boolean(enableMultiShots),
    generateMode: "INTELLIGENT",
  }
  const picFiles = []
  if (firstFrame) picFiles.push({ fileId: firstFrame })
  for (const fileId of [...imageList, ...videoList]) picFiles.push({ fileId })
  if (picFiles.length) body.picFiles = picFiles
  if (lastFrame) body.lastFrameFiles = [{ fileId: lastFrame }]
  // 表外模型不猜分组：猜错就是发一张必失败的单。
  const type = spec?.videoGenerateType ?? null
  if (type) body.videoGenerateType = type
  const data = await request(credential, API.generateVideo, {
    method: "POST",
    body,
    signal,
    retries: 0,
    timeoutMs: 60_000,
  }).catch((error) => { throw asSubmitError(error) })
  if (!data?.publicId) throw new DesignError("堆友没有返回任务 id，可能被风控拦下了", { code: "NO_PUBLIC_ID", status: 502, payload: data })
  return { publicId: data?.publicId ?? null, params: { ratio: chosenRatio, clarity: chosenClarity, duration: chosenDuration, type: type ?? "T2V", refs: picFiles.length + (lastFrame ? 1 : 0) }, raw: data }
}

export async function taskDetail(credential, publicId, { signal } = {}) {
  const data = await request(credential, `${API.taskDetail}?publicId=${encodeURIComponent(publicId)}`, { signal })
  return normalizeTask(data)
}

export async function waitForTask(credential, publicId, { intervalMs = 2500, timeoutMs = 600_000, signal } = {}) {
  if (!publicId) throw new DesignError("没有任务 id，无法等待生成结果", { code: "NO_PUBLIC_ID", status: 502 })
  const started = Date.now()
  let wait = intervalMs
  let transient = 0
  for (;;) {
    if (signal?.aborted) throw new DesignError("生成任务已取消", { code: "ABORTED" })
    let task
    try {
      task = await taskDetail(credential, publicId, { signal })
      transient = 0
    } catch (error) {
      // 登录失效/取消是终局；其余瞬时故障在预算内重试。
      // 任务已提交、堆豆已扣：一次轮询抖动不能变成可重试 503 让宿主整单重发（audit-24 D1）。
      if (isAbortError(error) || isSignInError(error)) throw error
      transient += 1
      if (transient > 5 || Date.now() - started > timeoutMs) {
        throw new DesignError(`生成任务状态查询失败，任务可能仍在进行：${publicId}（请到站点生成历史核对，勿直接重试）`, {
          code: "TASK_PENDING", status: 504, payload: { publicId, cause: String(error?.code ?? error?.message ?? "") },
        })
      }
      await abortableSleep(Math.min(wait, 5000), signal)
      continue
    }
    if (task.done) {
      if (!task.works.length) throw new DesignError("生成完成但没有产物", { code: "TASK_EMPTY", payload: task })
      return task
    }
    if (task.failed) throw new DesignError(`生成失败：${publicId}`, { code: "TASK_FAILED", payload: task })
    if (Date.now() - started > timeoutMs) throw new DesignError(`生成超时：${publicId}`, { code: "TASK_TIMEOUT", payload: task })
    await abortableSleep(wait, signal)
    // 退避：长任务不再每 2.5s 打一次详情（15 分钟约 300 次降到约 100 次）。
    wait = Math.min(10_000, Math.round(wait * 1.5))
  }
}

/** 轮询间隔也要能被取消：裸 setTimeout 会让用户取消后最多再白等一个 interval。 */
function abortableSleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DesignError("生成任务已取消", { code: "ABORTED" }))
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(new DesignError("生成任务已取消", { code: "ABORTED" }))
    }
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}
