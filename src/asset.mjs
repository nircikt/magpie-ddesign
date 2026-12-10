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

/** 站点只接受图片/视频素材；其他类型在 assetCreate 前就拦掉，省一次 400。 */
export function assertMediaName(fileName) {
  const name = String(fileName ?? "")
  if (!IMAGE_EXT.test(name) && !VIDEO_EXT.test(name)) {
    throw new DesignError("只支持上传图片（png/jpg/webp）或视频（mp4/mov）作为参考", { code: "UNSUPPORTED_MEDIA" })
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
export function ossPut(url, headers, body, { timeoutMs = 60_000 } = {}) {
  return new Promise((resolve, reject) => {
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
    })
    request.setTimeout(timeoutMs, () => request.destroy(new DesignError("素材上传超时", { code: "TIMEOUT", retryable: true })))
    request.on("error", (error) => reject(error instanceof DesignError ? error : new DesignError(`素材上传失败：${error.message}`, { code: "NETWORK", retryable: true })))
    request.end(payload)
  })
}

/** 从 URL / data URL / 裸 base64 取字节。 */
export async function bytesOf(source, { signal } = {}) {
  if (source instanceof Uint8Array || Buffer.isBuffer(source)) return { bytes: Buffer.from(source), mime: "" }
  const text = String(source ?? "").trim()
  if (!text) throw new DesignError("参考素材为空", { code: "EMPTY_MEDIA" })
  const dataUrl = /^data:([^;]+);base64,(.*)$/is.exec(text)
  if (dataUrl) return { bytes: Buffer.from(dataUrl[2], "base64"), mime: dataUrl[1] }
  if (/^https?:\/\//i.test(text)) {
    const response = await fetch(text, { signal })
    if (!response.ok) throw new DesignError(`参考素材下载失败 ${response.status}`, { code: "MEDIA_FETCH_FAILED", status: response.status })
    return { bytes: Buffer.from(await response.arrayBuffer()), mime: String(response.headers.get("content-type") ?? "") }
  }
  // 裸 base64（没有 data: 前缀）
  if (/^[A-Za-z0-9+/=\s]{64,}$/.test(text)) return { bytes: Buffer.from(text.replace(/\s+/g, ""), "base64"), mime: "" }
  throw new DesignError("参考素材只支持 http(s) URL、data URL 或 base64", { code: "EMPTY_MEDIA" })
}

/**
 * 上传一份参考素材，返回站内 fileId。
 * @returns {Promise<{fileId:string, url?:string, name:string}>}
 */
export async function uploadAsset(credential, source, { fileName, signal, fetcher } = {}) {
  const { bytes, mime } = await bytesOf(source, { signal })
  if (!bytes.length) throw new DesignError("参考素材为空", { code: "EMPTY_MEDIA" })
  const ext = extOf(fileName, mime)
  const name = assertMediaName(fileName && /\.[a-z0-9]+$/i.test(fileName) ? fileName : `reference-${Date.now()}.${ext}`)
  const contentType = mime && mime !== "application/octet-stream" ? mime : mimeOf(ext)

  const created = await request(credential, API.assetCreate, { method: "POST", body: { fileName: name }, signal, retries: 1 })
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
    : await ossPut(ossUrl({ bucket: created.bucket, region: created.region, key: created.key }), { date, "content-type": contentType, ...(created.stsToken ? { "x-oss-security-token": created.stsToken } : {}), authorization }, bytes)
  if (!(put.status >= 200 && put.status < 300)) {
    throw new DesignError(`素材上传失败 ${put.status}`, { code: "ASSET_UPLOAD_FAILED", status: put.status, retryable: put.status >= 500 })
  }

  const confirmed = await request(credential, API.assetConfirm, { method: "POST", body: { fileId }, signal, retries: 1 })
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
