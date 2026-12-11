// Round 23 (audit-149 C1): read-only tools regression.
// Credentials come from a temp plugin-auth.json (never the real one); fetch is stubbed.
import assert from "node:assert/strict"
import test from "node:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { DDesignPlugin } from "../index.mjs"
import { createTools, pickAccount, readStore, recordsOf, storeDirOf } from "../src/tools.mjs"

const J = (data, status = 200) => new Response(JSON.stringify({ success: true, data }), { status, headers: { "content-type": "application/json" } })
const COOKIE = "sid=tools-test-cookie"

function tempStore(entries) {
  const dir = mkdtempSync(join(tmpdir(), "ddesign-tools-"))
  writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify(entries), "utf8")
  return dir
}

const RECORD = { accountId: "u1", key: COOKIE, metadata: { cookie: COOKIE, csrf: "c", username: "tester" } }

function stubFetcher(handlers = {}) {
  const calls = []
  const fetcher = async (url, init = {}) => {
    const u = String(url)
    calls.push({ u, init, body: init.body ? JSON.parse(init.body) : null })
    for (const [frag, fn] of Object.entries(handlers)) {
      if (u.includes(frag)) return fn(u, init)
    }
    return J(null)
  }
  return { fetcher, calls }
}

test("tools: factory exposes exactly balance/tasks/records/generating with execute", async () => {
  const plugin = await DDesignPlugin()
  assert.deepEqual(Object.keys(plugin.tool).sort(), ["balance", "generating", "records", "tasks"])
  for (const t of Object.values(plugin.tool)) {
    assert.equal(typeof t.execute, "function")
    assert.equal(t.args.type, "object")
    assert.equal(t.args.additionalProperties, false)
  }
})

test("tools: balance returns amount + expiring, never leaks cookie", async () => {
  const dir = tempStore({ ddesign: RECORD })
  const { fetcher } = stubFetcher({
    getPoint: () => J({ amount: 500 }),
    getExpiringBalance: () => J({ pointCount: 3 }),
  })
  try {
    const tools = createTools({ storeDir: dir, fetcher })
    const out = await tools.balance.execute({}, {})
    assert.equal(out.signedIn, true)
    assert.equal(out.ok, true)
    assert.equal(out.amount, 500)
    assert.equal(out.expiringToday, 3)
    assert.equal(out.who, "tester")
    assert.ok(!JSON.stringify(out).includes(COOKIE), "cookie must never appear in tool output")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("tools: balance amount null stays null (unknown, not 0)", async () => {
  const dir = tempStore({ ddesign: RECORD })
  const { fetcher } = stubFetcher({ getPoint: () => J({}) })
  try {
    const tools = createTools({ storeDir: dir, fetcher })
    const out = await tools.balance.execute({}, {})
    assert.equal(out.amount, null)
    assert.match(out.note, /未知/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("tools: ctx.abort penetrates to the in-flight request (cancel propagation)", async () => {
  const dir = tempStore({ ddesign: RECORD })
  // request() merges the caller signal into its own timeout controller, so fetch sees
  // the internal signal; the contract is that aborting ctx.abort aborts the request.
  const { fetcher } = stubFetcher({
    getPoint: (u, init) => new Promise((resolve, reject) => {
      init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true })
    }),
  })
  const controller = new AbortController()
  try {
    const tools = createTools({ storeDir: dir, fetcher })
    const pending = tools.balance.execute({}, { abort: controller.signal })
    setTimeout(() => controller.abort(), 20)
    const out = await pending
    assert.equal(out.ok, false)
    assert.equal(out.code, "ABORTED", "host cancel must surface as ABORTED, not hang or fake success")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("tools: tasks normalizes list + daily checkin state", async () => {
  const dir = tempStore({ ddesign: RECORD })
  const { fetcher } = stubFetcher({
    queryPointTaskNew: () => J([
      { code: "EVERYDAY_LOGIN", name: "每日登录", state: "FINISHED", taskType: "EVERYDAY", rewardCount: 80 },
      { code: "X", name: "问卷", state: "INIT", taskType: "BASIC", rewardCount: 50 },
    ]),
  })
  try {
    const tools = createTools({ storeDir: dir, fetcher })
    const out = await tools.tasks.execute({}, {})
    assert.equal(out.ok, true)
    assert.equal(out.dailyCheckin.finished, true)
    assert.equal(out.dailyCheckin.reward, 80)
    assert.equal(out.pending, 1)
    assert.equal(out.tasks.length, 2)
    assert.equal(out.tasks[1].finished, false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("tools: records clamps pageNo/pageSize (host precheck is not the only defense)", async () => {
  const dir = tempStore({ ddesign: RECORD })
  const { fetcher, calls } = stubFetcher({
    listPointRecord: () => J({ list: [{ count: 80, actionType: "EVERYDAY_LOGIN", actionTypeDesc: "每日登录", gmtCreate: "2026-12-12", gmtExpiredlid: "2027-01-01" }] }),
  })
  try {
    const tools = createTools({ storeDir: dir, fetcher })
    const out = await tools.records.execute({ pageNo: 2.9, pageSize: 999 }, {})
    const sent = calls.find((c) => c.u.includes("listPointRecord"))
    assert.deepEqual(sent.body, { pageNo: 2, pageSize: 50 })
    assert.equal(out.records[0].count, 80)
    assert.equal(out.records[0].expiresAt, "2027-01-01")
    const out2 = await tools.records.execute({ pageNo: "abc", pageSize: null }, {})
    assert.equal(out2.pageNo, 1)
    assert.equal(out2.pageSize, 20)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("tools: generating passes raw site data through (no fabricated shape)", async () => {
  const dir = tempStore({ ddesign: RECORD })
  const raw = [{ publicId: "g1", state: "RUNNING" }]
  const { fetcher } = stubFetcher({ listGenerating: () => J(raw) })
  try {
    const tools = createTools({ storeDir: dir, fetcher })
    const out = await tools.generating.execute({}, {})
    assert.equal(out.ok, true)
    assert.deepEqual(out.generating, raw)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("tools: no account -> signedIn:false with login hint, no throw", async () => {
  const dir = tempStore({})
  try {
    const tools = createTools({ storeDir: dir, fetcher: async () => J(null) })
    const out = await tools.balance.execute({}, {})
    assert.equal(out.signedIn, false)
    assert.match(out.hint, /d\.design/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("tools: unknown account name lists available accounts, never falls through", async () => {
  const dir = tempStore({ "ddesign#a": RECORD, "ddesign#b": { ...RECORD, key: "sid=b", metadata: { ...RECORD.metadata, cookie: "sid=b", username: "bob" } } })
  try {
    const tools = createTools({ storeDir: dir, fetcher: async () => J(null) })
    const out = await tools.balance.execute({ account: "nope" }, {})
    assert.equal(out.signedIn, false)
    assert.match(out.error, /ddesign#a/)
    assert.match(out.error, /ddesign#b/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("tools: account picker selects by short name and uses that cookie", async () => {
  const dir = tempStore({ "ddesign#a": RECORD, "ddesign#b": { ...RECORD, key: "sid=b", metadata: { ...RECORD.metadata, cookie: "sid=b", username: "bob" } } })
  const { fetcher, calls } = stubFetcher({ getPoint: () => J({ amount: 7 }) })
  try {
    const tools = createTools({ storeDir: dir, fetcher })
    const out = await tools.balance.execute({ account: "b" }, {})
    assert.equal(out.account, "ddesign#b")
    assert.equal(out.who, "bob")
    const headers = JSON.stringify(calls[0].init.headers)
    assert.ok(headers.includes("sid=b"), "must use account b cookie")
    assert.ok(!headers.includes(COOKIE), "must not use account a cookie")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("tools: upstream 401 -> signedIn:false (login expired), not ok:true", async () => {
  const dir = tempStore({ ddesign: RECORD })
  const { fetcher } = stubFetcher({ getPoint: () => new Response(JSON.stringify({ success: false, code: "401", message: "expired" }), { status: 401, headers: { "content-type": "application/json" } }) })
  try {
    const tools = createTools({ storeDir: dir, fetcher })
    const out = await tools.balance.execute({}, {})
    assert.equal(out.signedIn, false)
    assert.equal(out.ok, false)
    assert.match(out.error, /重新登录/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("tools: BOM-prefixed plugin-auth.json still readable", () => {
  const dir = mkdtempSync(join(tmpdir(), "ddesign-tools-bom-"))
  writeFileSync(join(dir, "plugin-auth.json"), "\uFEFF" + JSON.stringify({ ddesign: RECORD }), "utf8")
  try {
    const store = readStore(join(dir, "plugin-auth.json"))
    assert.equal(recordsOf(store).length, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("tools: storeDirOf prefers ctx.directory with plugin-auth.json, else magpie config", () => {
  const dir = tempStore({ ddesign: RECORD })
  const empty = mkdtempSync(join(tmpdir(), "ddesign-tools-empty-"))
  const oldCfg = process.env.MAGPIE_CONFIG
  process.env.MAGPIE_CONFIG = empty
  try {
    assert.equal(storeDirOf(dir), dir, "directory with store wins (test injection)")
    assert.equal(storeDirOf(empty), empty, "falls back to MAGPIE_CONFIG")
    assert.equal(storeDirOf(undefined), empty)
  } finally {
    if (oldCfg === undefined) delete process.env.MAGPIE_CONFIG
    else process.env.MAGPIE_CONFIG = oldCfg
    rmSync(dir, { recursive: true, force: true })
    rmSync(empty, { recursive: true, force: true })
  }
})

test("tools: pickAccount default takes first record; exact key match works", () => {
  const store = { "ddesign#a": RECORD, "ddesign#b": RECORD, other: RECORD }
  assert.equal(pickAccount(store).rec.key, "ddesign#a")
  assert.equal(pickAccount(store, "ddesign#b").rec.key, "ddesign#b")
  assert.equal(pickAccount(store, "tester").rec.key, "ddesign#a", "username match")
  assert.equal(pickAccount(store, "ghost").rec, null)
  assert.deepEqual(pickAccount(store).accounts, ["ddesign#a", "ddesign#b"], "other provider excluded")
})