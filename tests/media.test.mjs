import test from "node:test"
import assert from "node:assert/strict"

import { clarityOf, normalizeTask, parseSize, ratioOf, resolveImageSize, waitForTask } from "../src/media.mjs"

test("parseSize 支持 x / * / X，非法值返回空对象", () => {
  assert.deepEqual(parseSize("1024x1024"), { width: 1024, height: 1024 })
  assert.deepEqual(parseSize("1376*768"), { width: 1376, height: 768 })
  assert.deepEqual(parseSize("768X1360"), { width: 768, height: 1360 })
  assert.deepEqual(parseSize("auto"), {})
  assert.deepEqual(parseSize(undefined), {})
  // 全角数字/ｘ NFKC 归一后不再静默丢弃 size 提示（audit-133）
  assert.deepEqual(parseSize("１０２４ｘ１０２４"), { width: 1024, height: 1024 })
  assert.deepEqual(parseSize("１３７６×７６８"), { width: 1376, height: 768 })
})

test("ratioOf 把宽高还原成站点的比例名", () => {
  assert.equal(ratioOf({ width: 1024, height: 1024 }), "1_1")
  assert.equal(ratioOf({ width: 1376, height: 768 }), "16_9")
  assert.equal(ratioOf({ width: 896, height: 1200 }), "3_4")
  assert.equal(ratioOf({ width: 0, height: 0 }), null)
})

test("clarityOf 按长边判断 1K/2K/4K", () => {
  assert.equal(clarityOf({ width: 1024, height: 1024 }), "1K")
  assert.equal(clarityOf({ width: 2048, height: 2048 }), "2K")
  assert.equal(clarityOf({ width: 4096, height: 4096 }), "4K")
})

test("resolveImageSize 读站点 whConfig", () => {
  const model = {
    modelConstraints: [{
      imageGenConstraint: {
        extra: {
          whConfig: {
            text: { "1K": { "1_1": { width: 1024, height: 1024 }, "16_9": { width: 1376, height: 768 } } },
            image: { "1K": { "1_1": { width: 1024, height: 1024 } } },
          },
        },
      },
    }],
  }
  assert.deepEqual(resolveImageSize(model, { clarity: "1K", ratio: "1_1" }), { width: 1024, height: 1024 })
  assert.deepEqual(resolveImageSize(model, { clarity: "1K", ratio: "16_9" }), { width: 1376, height: 768 })
  assert.equal(resolveImageSize(model, { clarity: "4K", ratio: "1_1" }), null)
  assert.equal(resolveImageSize({}, { clarity: "1K", ratio: "1_1" }), null)
})

test("normalizeTask 把生成结果整理成 url 列表", () => {
  const task = normalizeTask({
    publicId: "p1",
    state: "FINISHED",
    status: "SUCCEED",
    costPoint: 10,
    worksItems: [
      { fileWaterId: "abc", width: 1024, height: 1024 },
      { fileWaterId: "https://cdn.example/x.png" },
      { fileWaterId: null },
    ],
  })
  assert.equal(task.done, true)
  assert.equal(task.failed, false)
  assert.equal(task.works.length, 2)
  assert.match(task.works[0].url, /api\/asset\/preview\?key=abc/)
  assert.equal(task.works[1].url, "https://cdn.example/x.png")
})

test("normalizeTask 识别失败任务", () => {
  const task = normalizeTask({ publicId: "p2", state: "FAILED", status: "FAIL" })
  assert.equal(task.failed, true)
  assert.equal(task.done, false)
})

test("normalizeTask 兼容状态近义词和缺字段", () => {
  assert.equal(normalizeTask({ state: "SUCCESS", status: "SUCCEEDED" }).done, true)
  assert.equal(normalizeTask({ state: "FINISHED", status: null }).done, true)
  assert.equal(normalizeTask({ state: "CANCELLED", status: null }).failed, true)
  assert.equal(normalizeTask({ state: "PROCESSING", status: "SUCCEED" }).done, false)
  assert.equal(normalizeTask({ worksItems: null }).works.length, 0)
})

test("normalizeTask 空 worksItems 不屏蔽 results 真产物（audit-129 P3-6）", () => {
  const task = normalizeTask({ state: "SUCCEED", worksItems: [], results: [{ fileId: "y" }] })
  assert.equal(task.works.length, 1, "空数组应回退下一字段")
  assert.ok(task.works[0].url.includes("y"))
  // 首选字段非空时仍优先
  const both = normalizeTask({ state: "SUCCEED", worksItems: [{ fileId: "x" }], results: [{ fileId: "y" }] })
  assert.equal(both.works.length, 1)
  assert.ok(both.works[0].url.includes("x"))
})

test("waitForTask 轮询间隔中取消要立刻退出，不再白等一个 interval", async () => {
  const real = globalThis.fetch
  globalThis.fetch = async () => new Response(JSON.stringify({ success: true, data: { publicId: "p1", state: "GENERATING", status: "RUNNING" } }), { status: 200, headers: { "content-type": "application/json" } })
  const controller = new AbortController()
  const started = Date.now()
  setTimeout(() => controller.abort(), 100)
  try {
    await assert.rejects(
      waitForTask({ cookie: "sid=x", csrf: "c" }, "p1", { intervalMs: 5000, timeoutMs: 60000, signal: controller.signal }),
      (error) => error.code === "ABORTED",
    )
    assert.ok(Date.now() - started < 2000, "取消应在 2s 内生效，而不是等满 5s interval")
  } finally {
    globalThis.fetch = real
  }
})
