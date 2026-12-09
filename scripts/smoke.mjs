/**
 * End-to-end smoke test against the exact packages the installed DSH ships.
 *
 * It builds the real adapter (PiAiAdapter + pi-ai openai-completions) over the
 * real loopback shim, then drives one chat through pi-ai's own stream path with
 * a stub upstream. This is the test that proves the DSH seam is wired right:
 * the plugin's own unit tests deliberately stub the signer, so they cannot see
 * whether pi-ai's request shape survives the trip.
 *
 * Run from a directory whose node_modules holds the extracted runtime:
 *   node scripts/smoke.mjs
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAuthStore } from '../lib/store.mjs'
import { createCatalog } from '../lib/catalog-store.mjs'
import { createShim } from '../lib/shim.mjs'
import { createAdapter } from '../lib/adapter.mjs'
import { getRuntime } from '../lib/runtime-config.mjs'

const runtime = getRuntime()
const home = mkdtempSync(join(tmpdir(), 'qwenwork-smoke-'))
const store = createAuthStore({ dshHome: home, runtimeProvider: () => runtime })
store.save({
  type: 'oauth',
  access: 'smoke-access',
  refresh: 'smoke-refresh',
  uid: '99',
  machineId: 'smoke-machine',
  email: 'smoke@example.invalid',
  name: 'Smoke',
  organizationId: '',
  expires: Date.now() + 3600_000,
})
const catalog = createCatalog({})

const frame = (body) => 'data: ' + JSON.stringify({ body: JSON.stringify(body) }) + '\n\n'
const chunk = (delta, finishReason = null) => ({
  id: 'chatcmpl-smoke', object: 'chat.completion.chunk', created: 1,
  choices: [{ index: 0, delta, finish_reason: finishReason }],
})

let upstreamBody
let upstreamHeaders
const shim = createShim({
  store,
  catalog,
  runtimeProvider: () => runtime,
  // Stub the signer so the plaintext envelope pi-ai produced is observable.
  async signer(input) {
    upstreamBody = JSON.parse(input.body)
    return { url: '/algo/api/v2/service/pro/sse/agent_chat_generation', headers: {}, body: 'signed' }
  },
  async fetchImpl() {
    return new Response(
      frame(chunk({ role: 'assistant', content: '你好' })) +
      frame(chunk({ content: '，世界' })) +
      frame(chunk({}, 'stop')) +
      'data: {"body":"[DONE]"}\n\n',
      { status: 200, headers: { 'content-type': 'text/event-stream' } },
    )
  },
})
await shim.ready

const built = createAdapter({ shim, catalog, providerId: 'qwenwork', displayName: '千问办公 (QwenWork)' })

// 1. The adapter describes the route the way DSH's registry expects.
const info = built.adapter.providerInfo('qwenwork')
console.log('providerInfo:', JSON.stringify(info))
if (info.id !== 'qwenwork' || !info.name) throw new Error('providerInfo must preserve id and name')

const models = await built.adapter.listModels('qwenwork')
console.log('listModels:', models.length, 'models; first =', JSON.stringify(models[0]))
if (models.length === 0) throw new Error('listModels must offer the catalog')

const resolved = await built.adapter.resolveModel('qwenwork', 'deepseek-flash')
console.log('resolveModel:', JSON.stringify(resolved))
if (resolved.id !== 'deepseek-flash') throw new Error('resolveModel must describe the requested model')

// 2. Drive one chat through the adapter's own stream path.
const call = await built.adapter.prepareCall('qwenwork', 'deepseek-flash')
const text = []
let reasoning
let finished
for await (const event of call.stream({
  provider: 'qwenwork',
  model: 'deepseek-flash',
  messages: [
    { role: 'user', content: [{ type: 'text', text: '你好' }] },
  ],
  tools: [],
  reasoningEffort: 'high',
  signal: new AbortController().signal,
})) {
  if (event.type === 'text-delta' && typeof event.text === 'string') text.push(event.text)
  if (event.type === 'reasoning-delta') reasoning = (reasoning ?? '') + (event.text ?? '')
  if (event.type === 'finish') finished = event.reason ?? true
}
console.log('streamed text:', JSON.stringify(text.join('')))
console.log('finish:', JSON.stringify(finished))

// 3. What pi-ai actually asked the shim for.
console.log('upstream model_config:', JSON.stringify(upstreamBody.model_config))
console.log('upstream max_tokens:', upstreamBody.parameters.max_tokens)
console.log('upstream is_reasoning:', upstreamBody.model_config.is_reasoning)
console.log('upstream system:', JSON.stringify(upstreamBody.system || '').slice(0, 120))

if (text.join('') !== '你好，世界') throw new Error('the streamed text did not survive the adapter: ' + JSON.stringify(text.join('')))
if (upstreamBody.model_config.key !== 'deepseek-flash') throw new Error('the upstream request named the wrong model key')
if (upstreamBody.model_config.is_reasoning !== true) throw new Error('a reasoning level must enable the reasoning switch')
if (!(upstreamBody.parameters.max_tokens > 0)) throw new Error('the request must carry a positive output budget')
if (upstreamHeaders !== undefined) throw new Error('unexpected header capture')

// 4. An image turn must reach the shim, not die inside pi-ai.
//
// Admitting an image (`input: ['text', 'image']`) is not enough: pi-ai needs the
// harness attachment store to read the bytes, so an adapter without those two
// hooks answers every image turn with UNSUPPORTED_CONTENT — the model's vision
// setting would then be a switch that only changes the picker.
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)
const imageMessage = {
  role: 'user',
  content: [
    { type: 'text', text: '这张图里是什么？' },
    {
      type: 'image',
      attachment: {
        attachmentId: 'sha256:' + 'a'.repeat(64),
        mediaType: 'image/png',
        width: 1,
        height: 1,
        name: 'pasted.png',
        bytes: PNG.length,
      },
    },
  ],
}
// Only the store's contract matters here: pi-ai asks it for already-normalized
// request bytes and for the normalized copy's host path. The target check copies
// the shipped store's own guard — a stub that accepts anything cannot notice a
// route whose request-image budget is missing, which fails every real image turn
// with "Image request width must be a positive integer."
let requestedTarget
const imageStore = {
  imageHostPath: () => 'C:\\dsh-home\\attachments\\v1\\sha256-aa\\normalized.png',
  async readImageRequest(ref, target) {
    for (const [name, value] of [['width', target.width], ['height', target.height], ['maxBytes', target.maxBytes]]) {
      if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`Image request ${name} must be a positive integer.`)
    }
    requestedTarget = target
    return {
      data: PNG,
      mediaType: 'image/png',
      bytes: PNG.length,
      width: target.width,
      height: target.height,
    }
  },
}
const imageTurn = async (adapter) => {
  const call = await adapter.prepareCall('qwenwork', 'deepseek-flash')
  const chunks = []
  for await (const event of call.stream({
    provider: 'qwenwork',
    model: 'deepseek-flash',
    messages: [imageMessage],
    tools: [],
    reasoningEffort: 'high',
    signal: new AbortController().signal,
  })) {
    if (event.type === 'text-delta' && typeof event.text === 'string') chunks.push(event.text)
  }
  return chunks.join('')
}

const bare = createAdapter({ shim, catalog, providerId: 'qwenwork', displayName: '千问办公 (QwenWork)' })
let refusal
try {
  await imageTurn(bare.adapter)
} catch (error) {
  refusal = error
}
console.log('image refusal without the attachment store:', refusal && refusal.code)
if (refusal === undefined) throw new Error('an adapter with no attachment store must refuse the image turn')
if (refusal.code !== 'UNSUPPORTED_CONTENT') throw new Error('expected UNSUPPORTED_CONTENT, got ' + refusal.code)
if (!/durable attachment service/.test(refusal.message ?? '')) throw new Error('unexpected refusal: ' + refusal.message)

upstreamBody = undefined
const wired = createAdapter({
  shim,
  catalog,
  providerId: 'qwenwork',
  displayName: '千问办公 (QwenWork)',
  attachments: () => imageStore,
  // The mount's path mapping; the handle text only.
  mapHostPath: () => 'C:\\execution\\normalized.png',
})
const imageText = await imageTurn(wired.adapter)
const imageParts = upstreamBody.messages
  .flatMap((message) => (Array.isArray(message.content) ? message.content : []))
  .filter((part) => part.type === 'image_url')
const handle = upstreamBody.messages
  .flatMap((message) => (Array.isArray(message.content) ? message.content : []))
  .find((part) => part.type === 'text' && part.text.startsWith('Image "pasted.png"'))
console.log('image turn text:', JSON.stringify(imageText))
console.log('image parts upstream:', imageParts.length, 'is_vl:', upstreamBody.model_config.is_vl)
console.log('image request target:', JSON.stringify(requestedTarget))
console.log('image handle:', JSON.stringify(handle && handle.text).slice(0, 160))

if (imageText !== '你好，世界') throw new Error('the image turn did not stream: ' + JSON.stringify(imageText))
if (upstreamBody.model_config.is_vl !== true) throw new Error('an image turn must keep the is_vl flag on')
if (imageParts.length !== 1) throw new Error('expected exactly one image part upstream, got ' + imageParts.length)
if (!/^data:image\/png;base64,/.test(String(imageParts[0].image_url.url))) throw new Error('the image part must carry a base64 data URL')
if (requestedTarget === undefined) throw new Error('the store was never asked for request-image bytes')
if (!(requestedTarget.width > 0 && requestedTarget.height > 0 && requestedTarget.maxBytes > 0)) throw new Error('the request-image target is not usable: ' + JSON.stringify(requestedTarget))
if (handle === undefined) throw new Error('the model-facing image handle is missing')
if (!handle.text.includes('C:\\\\execution\\\\normalized.png')) throw new Error('the handle did not name the mapped normalized copy: ' + handle.text)

console.log('SMOKE OK')
shim.close()
rmSync(home, { recursive: true, force: true })
