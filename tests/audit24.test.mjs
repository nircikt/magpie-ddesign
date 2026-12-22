// audit-24 回归：本轮修复的 28 个问题逐条钉住（只 import 真实源码）。
import test from "node:test"
import assert from "node:assert/strict"

import { DesignError, errorResponse, chatErrorResponse, isAbortError } from "../src/http.mjs"
import { DDesignPlugin } from "../index.mjs"
import { waitForTask, pickCount, mediaDirectory, uploadLimitsOf } from "../src/media.mjs"
import { uploadAsset } from "../src/asset.mjs"
import { csrfOf, cookieOf } from "../src/credential.mjs"
import { usageHook } from "../src/auth.mjs"
import { modelsHook } from "../src/hooks.mjs"
import { MEDIA_MODELS, TEXT_MODELS, apiIdOf, bareModelName } from "../src/models.mjs"
import { enrichTextModels, liveTextCatalog } from "../src/catalog.mjs"
import { readRecords } from "../src/points.mjs"

function jsonResponse(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } })
}
function authOf(cookie) {
  return async () => ({ metadata: { cookie, csrf: "c" } })
}

test("D10 pickCount 向下取整：2.7 张给 2 张，绝不向上多扣一张", () => {
  assert.equal(pickCount([1, 2, 3, 4], 2.7), 2)
  assert.equal(pickCount([1, 2, 4, 8], 7.9), 4)
  assert.equal(pickCount([1, 2, 4, 8], 0.5), 1)
})

test("D5 用户取消 → 499 cancelled，不报成上游 502", async () => {
  const abort = new Error("aborted")
  abort.name = "AbortError"
  assert.equal(isAbortError(abort), true)
  const res = errorResponse(abort)
  assert.equal(res.status, 499)
  assert.equal((await res.json()).error.type, "cancelled")
  assert.equal(errorResponse(new DesignError("x", { code: "ABORTED" })).status, 499)
})

test("D24 402 → insufficient_quota + credit；TPM 限流带 quota 字样也不打 credit", async () => {
  const owed = await errorResponse(new DesignError("账户欠费", { status: 402 })).json()
  assert.equal(owed.error.type, "insufficient_quota")
  assert.equal(owed.error.credit, "exhausted")
  const tpm = chatErrorResponse(429, "Rate limit exceeded: allocated quota for TPM", { credit: false })
  assert.equal((await tpm.json()).error.credit, undefined)
  assert.equal(tpm.headers.get("retry-after"), "60")
  const quota = chatErrorResponse(429, "堆豆不足", { quota: true })
  assert.equal((await quota.json()).error.credit, "exhausted")
})

test("D6 未登录 loader 返回显式 401，而不是空对象", async () => {
  const plugin = await DDesignPlugin()
  const loader = await plugin.auth.loader(async () => ({}))
  assert.equal(typeof loader.fetch, "function")
  const res = await loader.fetch("http://x/v1/chat/completions", { method: "POST", body: "{}" })
  assert.equal(res.status, 401)
  assert.equal(res.headers.get("x-magpie-sign-in"), "expired")
  assert.equal((await res.json()).error.code, "sign_in_required")
})

test("D8 缺省 stream 即非流式（返回 JSON）；signal 已取消 → 499", async () => {
  const calls = []
  const stub = async (url, init) => {
    if (init?.signal?.aborted) {
      const error = new Error("aborted")
      error.name = "AbortError"
      throw error
    }
    calls.push({ url: String(url), body: String(init?.body ?? "") })
    return jsonResponse({ id: "c1", choices: [{ index: 0, message: { role: "assistant", content: "你好" }, finish_reason: "stop" }] })
  }
  const plugin = await DDesignPlugin({}, { fetch: stub })
  const loader = await plugin.auth.loader(authOf("sid=nonstream-default"))
  const res = await loader.fetch("http://x/v1/chat/completions", { method: "POST", body: JSON.stringify({ model: "qwen3.8-flash", messages: [{ role: "user", content: "hi" }] }) })
  assert.equal(res.status, 200)
  assert.match(res.headers.get("content-type") ?? "", /application\/json/)
  assert.equal((await res.json()).choices[0].message.content, "你好")
  assert.equal(calls.length, 1)

  const controller = new AbortController()
  controller.abort()
  const aborted = await loader.fetch("http://x/v1/chat/completions", { method: "POST", body: JSON.stringify({ model: "qwen3.8-flash", messages: [], stream: true }), signal: controller.signal })
  assert.equal(aborted.status, 499)
})

test("D1 waitForTask 瞬时失败重试后成功；持续失败报 TASK_PENDING(504) 并透出 task_id", async () => {
  let calls = 0
  const flaky = async () => {
    calls += 1
    if (calls === 1) throw new TypeError("socket hang up")
    return jsonResponse({ success: true, data: { publicId: "p1", state: "SUCCESS", worksItems: [{ fileId: "abc" }] } })
  }
  const task = await waitForTask({ cookie: "sid=wait-ok", csrf: "c", fetcher: flaky }, "p1", { intervalMs: 5, timeoutMs: 2000 })
  assert.equal(task.done, true)
  assert.equal(task.works.length, 1)

  const broken = async () => { throw new TypeError("socket hang up") }
  const error = await waitForTask({ cookie: "sid=wait-broken", csrf: "c", fetcher: broken }, "p2", { intervalMs: 5, timeoutMs: 50 }).catch((e) => e)
  assert.ok(error instanceof DesignError)
  assert.equal(error.code, "TASK_PENDING")
  const res = errorResponse(error)
  assert.equal(res.status, 504)
  assert.equal((await res.json()).error.task_id, "p2")
})

test("D7 共享目录请求：搭车方取消不毒化发起方，也不写失败缓存", async () => {
  let fetches = 0
  const fetcher = async () => {
    fetches += 1
    await new Promise((resolve) => setTimeout(resolve, 60))
    return jsonResponse({ success: true, data: { I2I: [{ publicId: "m1", name: "模型甲", freeCount: 0, isVip: false }] } })
  }
  const credential = { cookie: "sid=directory-follower-abort", csrf: "c", fetcher }
  const first = mediaDirectory(credential)
  await new Promise((resolve) => setTimeout(resolve, 5))
  const follower = new AbortController()
  const second = mediaDirectory(credential, { signal: follower.signal })
  setTimeout(() => follower.abort(), 10)
  const rejected = await second.catch((e) => e)
  assert.equal(rejected.code, "ABORTED")
  const groups = await first
  assert.equal(groups.I2I[0].name, "模型甲")
  const cached = await mediaDirectory(credential)
  assert.equal(cached.I2I[0].publicId, "m1")
  assert.equal(fetches, 1)
})

test("D11 上传规则从目录约束解析，并在 assetCreate 之前拦截不合法素材", async () => {
  const meta = {
    modelConstraints: JSON.stringify([{
      videoGenConstraint: {
        refUploadConfig: {
          uploadRules: [{
            uploadVideoConfig: { formats: ["mp4", "mov"], maxSizeMb: 30, maxCount: 3 },
            uploadImageConfig: { formats: ["png", "jpeg", "webp"], maxSizeMb: 10, maxCount: 9 },
          }],
        },
      },
    }]),
  }
  const limits = uploadLimitsOf(meta)
  assert.deepEqual(limits.video.formats, ["mp4", "mov"])
  assert.equal(limits.video.maxSizeMb, 30)
  assert.equal(limits.video.maxCount, 3)
  assert.equal(limits.image.maxSizeMb, 10)

  let calls = 0
  const fetcher = async () => { calls += 1; return jsonResponse({ success: true, data: {} }) }
  const gif = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"
  const error = await uploadAsset({ cookie: "sid=limits", csrf: "c", fetcher }, gif, { fileName: "a.gif", accept: "image", limits }).catch((e) => e)
  assert.equal(error.code, "UNSUPPORTED_MEDIA")
  assert.equal(calls, 0, "格式不合规时绝不先调 assetCreate 留孤儿")
  const tooBig = await uploadAsset({ cookie: "sid=limits", csrf: "c", fetcher }, gif, { fileName: "a.png", accept: "image", limits: { image: { formats: ["gif"], maxSizeMb: 0.000001, maxCount: 3 } } }).catch((e) => e)
  assert.equal(tooBig.code, "UNSUPPORTED_MEDIA")
  assert.equal(calls, 0)
})

test("D17 csrf 解码；同名 cookie 去重保留最后一次值", () => {
  assert.equal(csrfOf({ metadata: { csrf: "abc%2Bdef%3D" } }, ""), "abc+def=")
  assert.equal(csrfOf({ metadata: { csrf: "bad%" } }, ""), "bad%")
  assert.equal(cookieOf({ key: "sid=1; dup=a; x=2; dup=b" }), "sid=1; dup=b; x=2")
})

test("D2 过期扣除不计入已花，单独列过期窗口；卡片动作 ≤4", async () => {
  const now = new Date()
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 12).toISOString()
  const fetcher = async (url) => {
    const target = String(url)
    if (target.includes("getPoint")) return jsonResponse({ success: true, data: { amount: 100, userId: "u" } })
    if (target.includes("getExpiringBalance")) return jsonResponse({ success: true, data: { pointCount: 0 } })
    if (target.includes("queryPointTaskNew")) return jsonResponse({ success: true, data: [] })
    if (target.includes("queryPointRecords")) return jsonResponse({ success: true, data: { list: [
      { count: -80, actionType: "POINT_EXPIRE_DEDUCT", actionTypeDesc: "过期扣除", gmtCreate: today },
      { count: -12, actionTypeDesc: "图片生成", gmtCreate: today },
    ] } })
    return jsonResponse({ success: true, data: null })
  }
  const usage = await usageHook(fetcher)(authOf("sid=spend-expire-audit24"))
  assert.equal(usage.spending.todaySpend, 12)
  assert.equal(usage.spending.expired, 80)
  assert.ok(usage.windows.some((w) => w.name === "过期扣除"))
  assert.ok(usage.actions.length <= 4, "宿主硬截前 4 个按钮")
  assert.ok(usage.actions.some((a) => a.id === "spend"))
})

test("D14 VIP 模型展示名带 · VIP 后缀且名字可还原；免费模型不加", async () => {
  const entries = await modelsHook()()
  const vip = MEDIA_MODELS.find((m) => m.vip && !(m.free > 0))
  assert.ok(vip)
  assert.equal(entries[vip.id].name, `${vip.name} · VIP`)
  assert.equal(apiIdOf(entries[vip.id].name), vip.apiId)
  assert.equal(bareModelName(`${vip.id} · VIP`), vip.id)
  const free = MEDIA_MODELS.find((m) => m.free > 0)
  assert.equal(entries[free.id].name, free.name)
})

test("O1 动态目录只刷新已验证模型的元数据，不把未验证 live 模型注册进来", async () => {
  const live = [{ value: "qwen3.8-flash", maxContextLength: 123456, maxOutputLength: 4096, toolCall: false, reasoning: false, inputModalities: ["text"] }]
  const enriched = enrichTextModels(live)
  const hit = enriched.find((m) => m.apiId === "qwen3.8-flash")
  assert.equal(hit.context, 123456)
  assert.equal(hit.output, 4096)
  assert.equal(hit.tools, false)
  assert.equal(hit.vision, false)
  assert.equal(hit.reasoning, false)
  const untouched = enriched.find((m) => m.apiId === "qwen3.8-max")
  assert.equal(untouched.context, TEXT_MODELS.find((t) => t.apiId === "qwen3.8-max").context)
  assert.equal(enriched.some((m) => !m.available), false)

  const fetcher = async () => jsonResponse({ success: true, data: live })
  const list = await liveTextCatalog({ cookie: "sid=live-catalog-audit24", csrf: "c", fetcher })
  assert.equal(list.length, 1)
  assert.equal(list[0].value, "qwen3.8-flash")
})

test("D9 流水端点记忆：queryPointRecords 404 后下次直接走可用端点", async () => {
  const calls = []
  const fetcher = async (url) => {
    const target = String(url)
    calls.push(target)
    if (target.includes("queryPointRecords")) return jsonResponse({ success: false, code: "NOT_FOUND", message: "接口不存在" }, 404)
    return jsonResponse({ success: true, data: { list: [{ count: -3, actionTypeDesc: "图片生成", gmtCreate: new Date().toISOString() }] } })
  }
  const credential = { cookie: "sid=endpoint-memory-audit24", csrf: "c", fetcher }
  const first = await readRecords(credential)
  assert.equal(first.length, 1)
  assert.equal(calls.length, 2)
  calls.length = 0
  const second = await readRecords(credential)
  assert.equal(second.length, 1)
  assert.equal(calls.length, 1)
  assert.match(calls[0], /listPointRecord$/)
})