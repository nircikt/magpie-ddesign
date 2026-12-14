// BUG #535：上游把真错误包进 assistant 正文 + 非标准 finish_reason（实测 d.design qwen 通道 TPM 超限回
// `finish_reason:"error_finish"` + HTTP 200）时，宿主只看到 "Provider finish_reason: error_finish"，
// 既无 retry-after 也不退避换号。插件必须把它归一成真错误响应。
import test from 'node:test'
import assert from 'node:assert/strict'
import { loaderHook, upstreamErrorFromText } from '../src/auth.mjs'

const ALIYUN = {
  error: {
    message: 'Allocated quota exceeded, please increase your quota limit. For details, see: https://help.aliyun.com/zh/model-studio/error-code#token-limit',
    id: '606d3075-bee1-9ec6-87f0-e17a8b6f06e3',
    type: 'rate_limit_exceeded',
    code: 'rate_limit_exceeded',
  },
}

/** 实测帧形状：错误 JSON 塞在 delta.content 里，finish_reason 为非标准终态。 */
function frame(content, finishReason, extra = {}) {
  return { choices: [{ delta: { content, role: 'assistant' }, finish_reason: finishReason, index: 0 }], created: 1797240336, id: 'chatcmpl-x', object: 'chat.completion.chunk', ...extra }
}
const sseOf = (...chunks) => ['event:meta', 'data: {"traceId":"t1"}', '', ...chunks.flatMap((c) => [`data: ${typeof c === 'string' ? c : JSON.stringify(c)}`, '']), 'data: [DONE]', ''].join('\n')

function loaderReturning(body, { ctype = 'text/event-stream' } = {}) {
  return loaderHook(async () => new Response(body, { headers: { 'content-type': ctype } }))(async () => ({ key: 'sid=offline' }))
}
async function loaderOf(body, options) {
  return await loaderReturning(body, options)
}
async function chat(loaderPromise, stream) {
  const loader = await loaderPromise
  return loader.fetch('https://offline/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'qwen4-max', stream, max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] }),
  })
}

test('error-finish: token 配额限流归一成 429 + retry-after，且不打 credit', async () => {
  const payload = sseOf(
    frame('', null),
    frame(JSON.stringify(ALIYUN), 'error_finish'),
  )
  const hit = upstreamErrorFromText(payload)
  assert.equal(hit?.status, 429)
  assert.equal(hit.headers.get('retry-after'), '60')
  assert.equal(hit.headers.get('content-type'), 'application/json')
  const body = await hit.json()
  assert.equal(body.error.type, 'rate_limit_error')
  // 文案带 quota 也不能被 CREDIT_WORDS 误判成余额不足：账号是健康的，只是通道 TPM 超限
  assert.equal(body.error.credit, undefined)
  assert.doesNotMatch(body.error.message, /余额不足/)
  assert.match(body.error.message, /Allocated quota exceeded/)
  for (const stream of [true, false]) {
    const res = await chat(loaderReturning(payload), stream)
    assert.equal(res.status, 429)
    const json = await res.json()
    assert.equal(json.error.credit, undefined)
  }
})

test('error-finish: 非流式裸 JSON 与错误 ctype 路径同样归一', async () => {
  const bare = JSON.stringify(frame(JSON.stringify(ALIYUN), 'error_finish'))
  // stream:false 时上游回裸 JSON（无 data: 前缀）
  const res = await chat(loaderReturning(bare), false)
  assert.equal(res.status, 429)
  assert.equal((await res.json()).error.type, 'rate_limit_error')
  // content-type 不是 SSE 但 stream:true：走 sseFromPayload 分支，错误判据同样先行
  const res2 = await chat(loaderReturning(bare, { ctype: 'application/json' }), true)
  assert.equal(res2.status, 429)
})

test('error-finish: 非限流内嵌错误归 502 + kept（别摘账号）也不打 credit', async () => {
  const payload = sseOf(frame(JSON.stringify({ error: { message: 'upstream exploded', type: 'server_error', code: 'INTERNAL' } }), 'error_finish'))
  const hit = upstreamErrorFromText(payload)
  assert.equal(hit?.status, 502)
  assert.equal(hit.headers.get('x-magpie-sign-in'), 'kept')
  const body = await hit.json()
  assert.equal(body.error.credit, undefined)
  assert.match(body.error.message, /upstream exploded/)
})

test('error-finish: success:false 形态的内嵌信封也认', async () => {
  const payload = sseOf(frame(JSON.stringify({ success: false, code: 429, message: 'request rate limited' }), 'error_finish'))
  const hit = upstreamErrorFromText(payload)
  assert.equal(hit?.status, 429)
})

test('error-finish: content_filter 归 400（不该重试）', async () => {
  const hit = upstreamErrorFromText(sseOf(frame('', 'content_filter')))
  assert.equal(hit?.status, 400)
  assert.equal((await hit.json()).error.type, 'invalid_request_error')
})

test('error-finish: 无内嵌错误的 error_finish 也要拦住假成功', async () => {
  const hit = upstreamErrorFromText(sseOf(frame('', 'error_finish')))
  assert.equal(hit?.status, 502)
  assert.match((await hit.json()).error.message, /error_finish/)
  // 模糊终态值（error/failed）没有内嵌错误时不能瞎判，交给原有守卫
  assert.equal(upstreamErrorFromText(sseOf(frame('', 'error'))), null)
  assert.equal(upstreamErrorFromText(sseOf(frame('hello', 'failed'))), null)
})

test('error-finish: 正常内容零误伤', async () => {
  // 正文恰好是一段 JSON、但终态是 stop：绝不能被当成错误
  const asJson = JSON.stringify({ code: 429, message: 'quota insufficient balance' })
  for (const reason of ['stop', 'length', 'tool_calls', null]) {
    assert.equal(upstreamErrorFromText(sseOf(frame(asJson, reason))), null)
  }
  // 纯思维链、正常文本、正常工具调用帧
  assert.equal(upstreamErrorFromText(sseOf(frame('', null, {}))), null)
  assert.equal(upstreamErrorFromText(sseOf({ choices: [{ delta: { reasoning_content: 'thinking' }, index: 0 }] })), null)
  assert.equal(upstreamErrorFromText(sseOf({ choices: [{ delta: { content: '正常回答' }, finish_reason: 'stop', index: 0 }] })), null)
})

test('error-finish: 正常流仍原样透传（不因新判据引入额外缓冲）', async () => {
  const payload = sseOf(frame('你好', 'stop'))
  const res = await chat(loaderReturning(payload), true)
  assert.equal(res.status, 200)
  assert.match(res.headers.get('content-type'), /text\/event-stream/)
  const text = await res.text()
  assert.match(text, /你好/)
  assert.doesNotMatch(text, /traceId/)
})
