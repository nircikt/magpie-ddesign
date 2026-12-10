// 参考素材上传：站点的图片/视频参考、视频首帧/尾帧都要求传站内 fileId，
// 不是外部 URL。上传链路（与站点前端一致）：
//   1. POST /api/asset/assetCreate { fileName }  → { fileId, key, bucket, region, accessKeyId, accessKeySecret, stsToken }
//   2. PUT  https://<bucket>.<region>.aliyuncs.com/<key>  用 STS 临时凭证做 OSS V1 签名
//   3. POST /api/asset/assetConfirm { fileId }   → { fileId: "production/user/...png", url }
// 上传成功后把最终 fileId 交给生成接口（picFiles: [{fileId}]）。

import crypto from "node:crypto"
import https from "node:https"
import { API } from "./context.mjs"
import { DesignError, request } from "./http.mjs"
import { fetcherOf, fetchWith } from "./fetch-impl.mjs"

const IMAGE_EXT = /\.(png|jpe?g|webp|bmp|gif|heic)$/i
const VIDEO_EXT = /\.(mp4|mov|webm|m4v)$/i

export function extOf(name, mime) {
  const fromName = /\.([a-z0-9]+)$/i.exec(String(name ?? ""))?.[1]
  if (fromName) return fromName.toLowerCase()
  if (/png/i.test(String(mime ?? ""))) return "png"
  if (/jpe?g/i.test(String(mime ?? ""))) return "jpg"
  if (/webp/i.test(String(mime ?? ""))) return "webp"
  if (/mp4/i.test(String(mime ?? ""))) return "mp4"
  if (/mov/i.test(String(mime ?? ""))) return "mov"
  if (/heic|heif/i.test(String(mime ?? ""))) return "heic"
  return "bin"
}

export function mimeOf(ext) {
  switch (String(ext).toLowerCase()) {
    case "png": return "image/png"
    case "jpg":
    case "jpeg": return "image/jpeg"
    case "webp": return "image/webp"
    case "gif": return "image/gif"
    case "bmp": return "image/bmp"
    case "heic": return "image/heic"
    case "mp4": return "video/mp4"
    case "mov": return "video/quicktime"
    case "webm": return "video/webm"
    default: return "application/octet-stream"
  }
}

/** 裸 base64 没有文件名/MIME，只能看 magic bytes；否则会被当成 .bin 拒掉。 */
export function sniffExt(bytes) {
  const data = Buffer.from(bytes ?? [])
  if (data.length >= 8 && data[0] === 0x89 && data.toString("ascii", 1, 4) === "PNG") return "png"
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return "jpg"
  if (data.length >= 12 && data.toString("ascii", 0, 4) === "RIFF" && data.toString("ascii", 8, 12) === "WEBP") return "webp"
  if (data.length >= 12 && data.toString("ascii", 4, 8) === "ftyp") {
    const brand = data.toString("ascii", 8, 12)
    if (brand.startsWith("qt")) return "mov"
    // HEIC/HEIF 也是 ftyp 容器（heic/heix/hevc/hevx/mif1/msf1），是图片不是视频；
    // 不认出来会被当 mp4 上传成 video/mp4，站点按视频处理直接废掉这张参考图
    if (/^(heic|heix|hevc|hevx|mif1|msf1|heim|heis|hevm|hevs)/i.test(brand)) return "heic"
    return "mp4"
  }
  // GIF/BMP 也在站点接受的图片类型里，裸 base64 同样要能认出来
  if (data.length >= 6 && data.toString("ascii", 0, 3) === "GIF") return "gif"
  if (data.length >= 2 && data[0] === 0x42 && data[1] === 0x4d) return "bmp"
  return "bin"
}

/** 站点只接受图片/视频素材；其他类型在 assetCreate 前就拦掉，省一次 400。 */
export function assertMediaName(fileName) {
  const name = String(fileName ?? "")
  if (!IMAGE_EXT.test(name) && !VIDEO_EXT.test(name)) {
    throw new DesignError("只支持上传图片（png/jpg/webp/gif/bmp/heic）或视频（mp4/mov/webm/m4v）作为参考", { code: "UNSUPPORTED_MEDIA" })
  }
  return name
}

/** OSS V1 签名（STS 凭证只需把 x-oss-security-token 放进 CanonicalizedOSSHeaders）。 */
export function ossAuthorization({ method = "PUT", contentType = "", date, securityToken = "", bucket, key, accessKeyId, accessKeySecret, contentMd5 = "" }) {
  const canonicalHeaders = securityToken ? `x-oss-security-token:${securityToken}\n` : ""
  const stringToSign = `${method}\n${contentMd5}\n${contentType}\n${date}\n${canonicalHeaders}/${bucket}/${key}`
  const signature = crypto.createHmac("sha1", accessKeySecret).update(stringToSign).digest("base64")
  return `OSS ${accessKeyId}:${signature}`
}

export function ossUrl({ bucket, region, key }) {
  return `https://${bucket}.${region}.aliyuncs.com/${String(key).split("/").map(encodeURIComponent).join("/")}`
}

/**
 * OSS 直传。刻意用 node:https 而不是 fetch：宿主环境带着 HTTPS_PROXY，
 * 走 fetch 会把直传请求塞进代理，代理对 aliyuncs 常把连接掐掉（实测 ECONNRESET）。
 */
export function ossPut(url, headers, body, { timeoutMs = 60_000, signal } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DesignError("素材上传已取消", { code: "ABORTED" }))
      return
    }
    const target = new URL(url)
    const payload = Buffer.isBuffer(body) ? body : Buffer.from(body)
    const request = https.request({
      hostname: target.hostname,
      port: target.port || 443,
      path: `${target.pathname}${target.search}`,
      method: "PUT",
      headers: { ...headers, "content-length": payload.length },
    }, (response) => {
      const chunks = []
      response.on("data", (chunk) => chunks.push(chunk))
      response.on("end", () => resolve({ status: response.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8").slice(0, 300) }))
      response.on("error", (error) => {
        reject(error instanceof DesignError ? error : new DesignError(`素材上传失败：${error.message}`, { code: "NETWORK", retryable: true }))
      })
      response.on("aborted", () => reject(new DesignError("素材上传被中断", { code: "NETWORK", retryable: true })))
    })
    const onAbort = () => request.destroy(new DesignError("素材上传已取消", { code: "ABORTED" }))
    signal?.addEventListener("abort", onAbort, { once: true })
    request.setTimeout(timeoutMs, () => request.destroy(new DesignError("素材上传超时", { code: "TIMEOUT", retryable: true })))
    // request.setTimeout 是「socket 连上之后」的 idle 语义，连接建立/TLS 握手挂死它管不到；
    // 外层独立计时器兜住整个上传生命周期（audit-109 P3-5）
    const guard = setTimeout(() => request.destroy(new DesignError("素材上传超时", { code: "TIMEOUT", retryable: true })), timeoutMs)
    request.on("error", (error) => {
      clearTimeout(guard)
      signal?.removeEventListener("abort", onAbort)
      reject(error instanceof DesignError ? error : new DesignError(`素材上传失败：${error.message}`, { code: "NETWORK", retryable: true }))
    })
    request.on("close", () => { clearTimeout(guard); signal?.removeEventListener("abort", onAbort) })
    request.end(payload)
  })
}

/** 从 URL / data URL / 裸 base64 取字节。 */
export async function bytesOf(source, { signal, timeoutMs = 30_000, httpFetch } = {}) {
  if (source instanceof Uint8Array || Buffer.isBuffer(source)) return { bytes: Buffer.from(source), mime: "" }
  // {url} 对象与字符串 URL 同义（firstMedia 归一化前的原始形态也可能流到这里）
  if (source && typeof source === "object" && typeof source.url === "string") return bytesOf(source.url, { signal, timeoutMs, httpFetch })
  const text = String(source ?? "").trim()
  if (!text) throw new DesignError("参考素材为空", { code: "EMPTY_MEDIA" })
  const dataUrl = /^data:([^,]*?);base64,(.*)$/is.exec(text)
  // mime 取第一个参数前的部分：data:image/png;charset=utf-8;base64,… 也要认（audit-109 P3-4）
  if (dataUrl) return { bytes: assertNotTruncated(decodeBase64(dataUrl[2])), mime: dataUrl[1].split(";")[0].trim() }
  if (/^https?:\/\//i.test(text)) {
    // 外部 CDN 挂死不能把生成请求永久挂起；外部 401/404 是素材问题，不是堆友登录态，
    // 所以错误不带外部 status（否则 errorResponse 原样保留 401，宿主会摘掉整个账号）。
    const timeout = AbortSignal.timeout(timeoutMs)
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout
    let response
    try {
      response = await (httpFetch ?? fetchWith)(text, { signal: combined })
    } catch (error) {
      if (signal?.aborted) throw new DesignError("参考素材下载已取消", { code: "ABORTED" })
      if (error?.name === "TimeoutError" || timeout.aborted) throw new DesignError(`参考素材下载超时（${Math.round(timeoutMs / 1000)} 秒）`, { code: "TIMEOUT", retryable: true })
      throw new DesignError(`参考素材下载失败：${String(error?.message ?? error)}`, { code: "NETWORK", retryable: true })
    }
    if (!response.ok) throw new DesignError(`参考素材下载失败 ${response.status}（外部链接可能过期或防盗链）`, { code: "MEDIA_FETCH_FAILED" })
    return { bytes: Buffer.from(await response.arrayBuffer()), mime: String(response.headers.get("content-type") ?? "") }
  }
  // 裸 base64（没有 data: 前缀）
  if (/^[A-Za-z0-9+/=\s]{64,}$/.test(text)) return { bytes: assertNotTruncated(decodeBase64(text)), mime: "" }
  throw new DesignError("参考素材只支持 http(s) URL、data URL 或 base64", { code: "EMPTY_MEDIA" })
}

/** Buffer.from 会静默忽略非法字符、错位的截断也能解出半张图；重编码比对（去 padding 后）挡住损坏。 */
function decodeBase64(text) {
  const clean = String(text ?? "").replace(/\s+/g, "")
  const bytes = Buffer.from(clean, "base64")
  const roundTrip = bytes.toString("base64").replace(/=+$/, "")
  const expected = clean.replace(/=+$/, "")
  if (!bytes.length || roundTrip !== expected) {
    throw new DesignError("参考素材的 base64 不完整或损坏", { code: "EMPTY_MEDIA" })
  }
  return bytes
}

/** 4 字符整倍数的截断仍是合法 base64，重编码比对查不出；用格式收尾标记兜底（PNG IEND / JPEG FFD9）。 */
function assertNotTruncated(bytes) {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes.toString("ascii", 1, 4) === "PNG") {
    if (bytes.length < 12 || bytes.toString("ascii", bytes.length - 8, bytes.length - 4) !== "IEND") {
      throw new DesignError("参考素材的 base64 不完整或损坏", { code: "EMPTY_MEDIA" })
    }
  } else if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    if (bytes[bytes.length - 2] !== 0xff || bytes[bytes.length - 1] !== 0xd9) {
      throw new DesignError("参考素材的 base64 不完整或损坏", { code: "EMPTY_MEDIA" })
    }
  }
  return bytes
}

/**
 * 上传一份参考素材，返回站内 fileId。
 * @returns {Promise<{fileId:string, url?:string, name:string}>}
 */
export async function uploadAsset(credential, source, { fileName, signal, fetcher } = {}) {
  const { bytes, mime } = await bytesOf(source, { signal, httpFetch: fetcherOf(credential) })
  if (!bytes.length) throw new DesignError("参考素材为空", { code: "EMPTY_MEDIA" })
  const namedExt = extOf(fileName, mime)
  const ext = namedExt === "bin" ? sniffExt(bytes) : namedExt
  const name = assertMediaName(fileName && /\.[a-z0-9]+$/i.test(fileName) ? fileName : `reference-${Date.now()}.${ext}`)
  const contentType = mime && mime !== "application/octet-stream" ? mime : mimeOf(ext)

  // 建单/确认都是 POST：重发会重复建单（站点会留一堆空素材），只发一次
  const created = await request(credential, API.assetCreate, { method: "POST", body: { fileName: name }, signal, retries: 0 })
  const fileId = created?.fileId
  const granted = created?.accessKeyId
  if (!fileId || !granted) throw new DesignError("素材创建失败：站点没有返回上传凭证", { code: "ASSET_CREATE_FAILED", payload: created })

  const date = new Date().toUTCString()
  const authorization = ossAuthorization({
    method: "PUT",
    contentType,
    date,
    securityToken: created.stsToken ?? "",
    bucket: created.bucket,
    key: created.key,
    accessKeyId: created.accessKeyId,
    accessKeySecret: created.accessKeySecret,
  })
  const put = fetcher
    ? await fetcher(ossUrl({ bucket: created.bucket, region: created.region, key: created.key }), {
      method: "PUT",
      headers: { date, "content-type": contentType, ...(created.stsToken ? { "x-oss-security-token": created.stsToken } : {}), authorization },
      body: bytes,
      signal,
    }).then((response) => ({ status: response.status, ok: response.ok }))
    : await ossPut(ossUrl({ bucket: created.bucket, region: created.region, key: created.key }), { date, "content-type": contentType, ...(created.stsToken ? { "x-oss-security-token": created.stsToken } : {}), authorization }, bytes, { signal })
  if (!(put.status >= 200 && put.status < 300)) {
    throw new DesignError(`素材上传失败 ${put.status}`, { code: "ASSET_UPLOAD_FAILED", status: put.status, retryable: put.status >= 500 })
  }

  // confirm 失败时站点已留有素材（无删除端点）：把 fileId 带进错误 payload，便于排查/手工清理
  let confirmed
  try {
    confirmed = await request(credential, API.assetConfirm, { method: "POST", body: { fileId }, signal, retries: 0 })
  } catch (error) {
    if (error instanceof DesignError) error.payload = { ...(error.payload ?? {}), orphanFileId: fileId }
    throw error
  }
  const finalId = confirmed?.fileId ?? fileId
  return { fileId: finalId, url: confirmed?.url ?? null, name }
}

/** 批量上传，保序；任何一张失败整体失败（生成请求不能缺图）。支持 URL/字符串与 {bytes,name} 两种来源。 */
export async function uploadAssets(credential, sources, { prefix = "reference", signal, fetcher } = {}) {
  const list = (Array.isArray(sources) ? sources : [sources]).filter((item) => item != null && item !== "")
  const out = []
  for (let index = 0; index < list.length; index += 1) {
    const item = list[index]
    const isBlobSource = item && typeof item === "object" && !(item instanceof Uint8Array) && !Buffer.isBuffer(item) && item.bytes
    const source = isBlobSource ? item.bytes : item
    const fileName = isBlobSource && item.name ? item.name : `${prefix}-${index + 1}`
    out.push(await uploadAsset(credential, source, { fileName, signal, fetcher }))
  }
  return out
}
