/**
 * The DSH-facing adapter: pi-ai model descriptors + a PiAiAdapter whose
 * profiles point at the loopback shim.
 *
 * This mirrors how dsh-connect-autoclaw / workbuddy / qoder assemble a route on
 * the public `dsh-llm-pi-ai` seam (PiAiAdapter + createProvider +
 * openAICompletionsApi): the shim speaks OpenAI chat completions, so pi-ai
 * needs nothing special, and DSH keeps its own request contract, tool loop and
 * reasoning handling.
 *
 * The three per-model overrides all land in the descriptor, because that is the
 * only place DSH reads capability from:
 *   - `contextWindow` sizes DSH's context budget for that model;
 *   - `input` decides whether an image attachment is admitted or refused before
 *     the request is built;
 *   - `thinkingLevelMap` decides which thinking levels the picker offers, and
 *     `profile.reasoning` supplies the default when the model override is clear.
 *
 * Admitting an image is not the same as sending one. Once `input` includes
 * `image`, pi-ai must be able to read the image bytes out of DSH's durable
 * attachment store, so the adapter also takes the two image hooks the host's own
 * pi-ai route supplies: `resolveAttachments` (the store) and `resolveImageAccess`
 * (the normalized copy's path for the model-facing handle text). Both are
 * resolved lazily, per request, because the store mounts after this adapter is
 * registered and can be replaced at runtime.
 */
import { createProvider } from '@earendil-works/pi-ai'
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy'
import { resolveImageAttachmentAccess } from '@deepseek-ai/dsh-llm'
import { PiAiAdapter } from '@deepseek-ai/dsh-llm-pi-ai'
import { outputTokenLimit } from './catalog-store.mjs'
import { EFFORTS } from './model-state.mjs'

/** Subscription credits are not priced per token; report zero rather than guess. */
const NO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }

/**
 * The per-image request budget pi-ai derives every image's target from.
 *
 * DSH turns each attached image into a deterministic inline version: the
 * attachment store re-encodes it to fit `requestImagePixelBudget` total pixels
 * and `requestImageMaxBytes` encoded bytes, then hands pi-ai a target of
 * `width`, `height` and `maxBytes` — three positive integers the store enforces.
 * A hand-assembled profile never passes through pi-ai's config schema, so it
 * inherits none of the schema's defaults: with these unset the store receives a
 * `NaN` width and every image turn fails with "Image request width must be a
 * positive integer." These are the schema's own defaults (2048x2048 pixels,
 * 1 MiB), so an image is prepared exactly as on a built-in route.
 */
const REQUEST_IMAGE_PIXEL_BUDGET = 2048 * 2048
const REQUEST_IMAGE_MAX_BYTES = 1024 * 1024

/**
 * Inert pi-ai auth plane: the shim secret is the only credential, resolved per
 * request, so pi-ai's own credential lifecycle must never manufacture one.
 */
const INERT_AUTH = {
  credentials: {
    async read() {},
    async list() { return [] },
    async modify() { throw new Error('dsh-connect-qwenwork: this route has no pi-ai credential lifecycle') },
    async delete() {},
  },
  authContext: {
    async env() {},
    async fileExists() { return false },
  },
}

/**
 * The thinking levels this route understands, low to high.
 *
 * QwenWork takes a single `is_reasoning` switch, so every level maps to itself
 * and `off` maps to the literal string "none". It must NOT be null: DSH treats
 * a null mapping as "this model cannot be asked for that level" and then refuses
 * an explicit `off` with UNSUPPORTED_REASONING_EFFORT — which would leave the
 * user no way to turn thinking off. pi-ai recognises "none" as the off spelling
 * and sends no `reasoning_effort`, which is exactly the request we want.
 */
function thinkingLevelMap() {
  const map = Object.fromEntries(EFFORTS.filter((level) => level !== 'off').map((level) => [level, level]))
  map.off = 'none'
  return map
}

/** One pi-ai model descriptor pointing at the shim, with the overrides applied. */
function toPiModel(model, baseUrl, provider) {
  return {
    id: model.id,
    name: model.name,
    api: 'openai-completions',
    provider,
    baseUrl,
    // The resolved capability, not the catalog's raw claim: an override can put
    // a text-only model into image mode, or keep images out of a vision model.
    input: model.vision ? ['text', 'image'] : ['text'],
    cost: NO_COST,
    contextWindow: model.contextWindow,
    maxTokens: outputTokenLimit(model),
    reasoning: model.reasoning === true,
    ...(model.reasoning === true ? { thinkingLevelMap: thinkingLevelMap() } : {}),
    compat: {
      // QwenWork bills in credits and has no verified per-token price.
      supportsDeveloperRole: false,
      supportsStore: false,
      maxTokensField: 'max_tokens',
      supportsReasoningEffort: model.reasoning === true,
      supportsFinishReason: true,
      supportsStrictMode: false,
    },
  }
}

/**
 * Assemble the adapter.
 *
 * `getModels` re-reads the shim's base URL on every call so the ephemeral port
 * applies from the first snapshot after startup, and a restart never leaves a
 * model pointing at a dead port. The model list itself comes from the catalog
 * with overrides applied, so a switch or a capability change shows up without
 * restarting the process.
 */
export function createAdapter(options) {
  const shim = options.shim
  const providerId = options.providerId
  const displayName = options.displayName
  const catalog = options.catalog

  /**
   * The durable attachment store, resolved per request.
   *
   * pi-ai fails an image turn with UNSUPPORTED_CONTENT ("pi-ai image input
   * requires the durable attachment service") when this returns undefined, so a
   * route that advertises `input: ['text', 'image']` without it can never accept
   * an image. Absent means the host really has no attachment service: the same
   * refusal is then the honest answer.
   */
  const resolveAttachments = () => options.attachments?.()

  /** The models DSH should see right now, overrides applied. */
  const resolvedModels = () => catalog.listResolved()

  const buildModels = () => {
    const baseUrl = shim.baseUrl() + '/v1'
    return resolvedModels().map((model) => toPiModel(model, baseUrl, providerId))
  }

  /**
   * The route-level default thinking level.
   *
   * A per-model override is the model's own default, and DSH carries only one
   * default per route — so this reports the level the majority of models ask
   * for, falling back to `high` when none do. A model's own override still wins
   * at request time because DSH sends the level it displays for that model.
   */
  const defaultReasoning = () => {
    const asked = resolvedModels().map((model) => model.effort).filter((level) => typeof level === 'string')
    if (asked.length === 0) return 'high'
    const counts = new Map()
    for (const level of asked) counts.set(level, (counts.get(level) ?? 0) + 1)
    return [...counts.entries()].sort((a, b) => b[1] - a[1])[0][0]
  }

  const provider = {
    ...createProvider({
      id: providerId,
      name: displayName,
      auth: {
        apiKey: {
          name: 'QwenWork shim secret',
          async resolve() {
            return { auth: { apiKey: shim.secret() }, source: 'QwenWork' }
          },
        },
      },
      models: buildModels(),
      api: openAICompletionsApi(),
    }),
    getModels: () => buildModels(),
  }

  const profile = () => ({
    provider: providerId,
    displayName,
    streamIdleTimeoutMs: 600000,
    configuredMaxTokens: new Map(),
    modelErrors: new Map(),
    reasoning: defaultReasoning(),
    // The two budgets a request image's target is derived from. They are part of
    // the profile contract, not of the adapter config, so nothing fills them in
    // for a hand-built profile: omit them and the store rejects the image.
    requestImagePixelBudget: REQUEST_IMAGE_PIXEL_BUDGET,
    requestImageMaxBytes: REQUEST_IMAGE_MAX_BYTES,
    piProvider: provider,
  })

  return {
    adapter: new PiAiAdapter({
      profiles: () => new Map([[providerId, profile()]]),
      auth: INERT_AUTH,
      resolveApiKey: async () => shim.secret(),
      resolveAttachments,
      // Only the model-facing handle text needs this path; the image bytes come
      // from the attachment store itself. A mount that cannot map the stored
      // copy degrades that sentence, never the turn.
      resolveImageAccess: (attachments, ref) => resolveImageAttachmentAccess(
        attachments,
        (hostPath) => options.mapHostPath?.(hostPath),
        ref,
      ),
    }),
    models: () => resolvedModels(),
  }
}
