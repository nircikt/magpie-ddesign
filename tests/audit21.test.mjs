import test from 'node:test'
import assert from 'node:assert/strict'
import { methodsHook, upstreamErrorFromText, loaderHook } from '../src/auth.mjs'
import { DesignError, errorResponse } from '../src/http.mjs'
import { waitForTask } from '../src/media.mjs'

test('audit21: empty choices must not hide quota errors', async () => {
  const payload = 'data: {"code":429,"message":"quota insufficient balance","choices":[{"index":0,"delta":{}}]}\n\n'
  const r = upstreamErrorFromText(payload)
  assert.equal(r?.status, 429)
  assert.equal((await r.json()).error.credit, 'exhausted')
  const loader = await loaderHook(async () => new Response(payload, {headers:{'content-type':'text/event-stream'}}))(async () => ({key:'sid=offline-audit21'}))
  const streamed = await loader.fetch('https://offline/chat/completions', {body:JSON.stringify({model:'qwen3.8-flash',stream:true})})
  assert.equal(streamed.status,429)
  assert.equal((await streamed.json()).error.credit,'exhausted')
  for (const delta of [{content:'error code 429'}, {reasoning_content:'checking error'}, {tool_calls:[{id:'t'}]}]) {
    assert.equal(upstreamErrorFromText('data: '+JSON.stringify({code:429,message:'quota',choices:[{delta}]})+'\n\n'),null)
  }
})

test('audit21: completed empty task shares terminal task status', async () => {
  const credential={cookie:'sid=offline-audit21',fetcher:async()=>new Response(JSON.stringify({success:true,data:{state:'FINISHED',worksItems:[]}}))}
  let caught
  try {await waitForTask(credential,'task-audit21')} catch(e) {caught=e}
  assert.equal(caught?.code,'TASK_EMPTY')
  assert.equal(errorResponse(caught).status,504)
  assert.equal(errorResponse(new DesignError('empty',{code:'TASK_EMPTY',status:502})).status,504)
  assert.equal(errorResponse(new DesignError('missing',{code:'NO_PUBLIC_ID'})).status,502)
})

test('audit21: pasted cookie decodes csrf once and tolerates malformed escape', async () => {
  const methods=methodsHook(async()=>new Response(JSON.stringify({success:true,data:{userId:'offline-audit21'}})))
  for (const [raw,want] of [['abc%2Fdef','abc/def'],['abc%252Fdef','abc%2Fdef'],['abc%','abc%']]) {
    const r=await methods[1].authorize('sid=offline; XSRF-TOKEN='+raw)
    assert.equal(r.type,'success')
    assert.equal(r.metadata.csrf,want)
    assert.equal(r.key,'sid=offline; XSRF-TOKEN='+raw)
  }
})
