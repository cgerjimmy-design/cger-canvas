import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mountModels } from '../packages/server/src/server/models.ts'

const endpoints = {}
const group = { id: 'test', apiKey: 'local-only', models: [{ name: 'chat', capability: 'text' }] }
const store = { read: async () => ({ value: [{ baseUrl: 'https://example.invalid', groups: [group] }] }) }
mountModels({ post: (url, handler) => { endpoints[url] = handler }, get() {}, put() {} }, store, {})
const original = globalThis.fetch
try {
 for (const [protocol, optional, expected] of [
  ['responses', {}, { authorization: 'Bearer local-only' }],
  ['chat-completions', {'openai-beta':'assistants=v2'}, {authorization: 'Bearer local-only', 'openai-beta':'assistants=v2'}],
  ['anthropic', {}, { 'x-api-key': 'local-only', 'anthropic-version': '2023-06-01' }],
  ['anthropic', {'anthropic-version':'custom', 'anthropic-beta':'v'}, { 'x-api-key':'local-only', 'anthropic-version':'custom', 'anthropic-beta':'v' }],
  ['gemini', {}, {'x-goog-api-key':'local-only'}],
 ]) {
  let captured
  globalThis.fetch = async (_, options) => {
   captured = Object.fromEntries(new Headers(options.headers))
   return Response.json({ok:true})
  }
  const res = Object.assign(new EventEmitter(), {json(data){this.result=data}})
  await endpoints['/api/models/agent']({body:{groupId:'test',model:'chat',protocol,stream:false,body:{},protocolHeaders:{...optional, Authorization:'unexpected'}}},res)
  assert.equal(res.result.ok,true)
  assert.deepEqual(captured, {'content-type':'application/json',...expected})
 }
 console.log('PASS five isolated header sets, no external requests')
} finally {globalThis.fetch=original}
