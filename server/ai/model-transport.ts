import { createAnthropic } from "@ai-sdk/anthropic"
import { createDeepSeek } from "@ai-sdk/deepseek"
import { createOpenAI } from "@ai-sdk/openai"
import { createOpenAICompatible } from "@ai-sdk/openai-compatible"
import type { LanguageModelUsage } from "ai"
import type { RequestSizes, TokenUsage } from "../../shared/schemas/assistant-trace.js"
import { aiFailure } from "./failure.js"
import type { ModelPolicy } from "./model-policy.js"
import type { AiConfig } from "./schemas/configuration.js"

export type UsageObserver = (tokens: TokenUsage) => void

function count(value?: number) {
    return value !== undefined && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

// The SDK exposes the provider's raw usage object, which may contain arbitrary
// metadata. Keep only validated counters. DeepSeek fills absent counters with 0.
function reportedTokens(provider: AiConfig["provider"], usage: LanguageModelUsage): TokenUsage {
    const raw = provider === "deepseek" ? usage.raw : undefined
    const details = raw?.prompt_tokens_details
    const cacheKnown = !raw || raw.prompt_cache_hit_tokens != null ||
        (details && typeof details === "object" && "cached_tokens" in details && details.cached_tokens != null)
    const completion = raw?.completion_tokens_details
    const reasoningKnown = !raw || (completion && typeof completion === "object" && "reasoning_tokens" in completion && completion.reasoning_tokens != null)
    return {
        inputTokens: raw && raw.prompt_tokens == null ? undefined : count(usage.inputTokens),
        outputTokens: raw && raw.completion_tokens == null ? undefined : count(usage.outputTokens),
        cacheReadTokens: cacheKnown ? count(usage.inputTokenDetails.cacheReadTokens) : undefined,
        cacheWriteTokens: count(usage.inputTokenDetails.cacheWriteTokens),
        noCacheTokens: cacheKnown ? count(usage.inputTokenDetails.noCacheTokens) : undefined,
        reasoningTokens: reasoningKnown ? count(usage.outputTokenDetails.reasoningTokens) : undefined,
    }
}

// Count only serialized sections. Never retain messages, URLs or headers.
function requestSizes(body: string, catalogBytes: number): RequestSizes | undefined {
    const request = JSON.parse(body)
    if (!Array.isArray(request.messages)) return
    const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value))
    const system = (m: { role: string }) => m.role === "system" || m.role === "developer"
    return {
        toolBytes: bytes(request.tools ?? request.output_config?.format ?? request.response_format ?? []) + catalogBytes,
        systemBytes: bytes(request.system ?? request.messages.filter(system)),
        contextBytes: Math.max(0, bytes(request.messages.filter((m: { role: string }) => !system(m))) - catalogBytes),
    }
}

const MAX_RESPONSE_BYTES = 2_000_000
const WORKSPACE_OUTPUT_RESERVE = 8_192

function languageModel(config: AiConfig, fetch: typeof globalThis.fetch) {
    const settings = { baseURL: config.baseUrl.replace(/\/+$/, ""), apiKey: config.apiKey, fetch }
    switch (config.provider) {
        case "deepseek":
            return createDeepSeek(settings).chat(config.model)
        case "openai":
            return createOpenAI(settings).chat(config.model)
        case "anthropic":
            return createAnthropic(settings).chat(config.model)
        case "custom":
            return createOpenAICompatible({ ...settings, name: "shuriva" }).chatModel(config.model)
    }
}

type RequestOptions = {
    policy?: ModelPolicy
    maxOutputTokens?: number
    catalogBytes?: number
    beforeSend?: (bytes: number) => void
    onDispatch?: (bytes: number, sizes?: RequestSizes) => void
    onUsage?: UsageObserver
}

// Every model operation has exactly one permitted HTTP request, including tests, repairs and description batches.
export function createModelRequest(config: AiConfig, { policy, maxOutputTokens, catalogBytes = 0, beforeSend, onDispatch, onUsage }: RequestOptions) {
    const limit = maxOutputTokens ?? (policy?.limitsTokens ? WORKSPACE_OUTPUT_RESERVE : undefined)
    let sent = false
    let settle: ReturnType<ModelPolicy["reserve"]> | undefined
    let reported: (TokenUsage & { totalTokens?: number }) | undefined
    const model = languageModel(config, (input, init) => {
        if (sent || typeof init?.body !== "string") throw aiFailure("ai_invalid_response")
        sent = true
        init.signal?.throwIfAborted()
        const bytes = Buffer.byteLength(init.body, "utf8")
        beforeSend?.(bytes)
        settle = policy?.reserve(input instanceof Request ? input.url : String(input), bytes, limit ?? WORKSPACE_OUTPUT_RESERVE)
        onDispatch?.(bytes, requestSizes(init.body, catalogBytes))
        return boundedFetch(input, init)
    })
    return {
        model,
        maxOutputTokens: limit,
        // The provider has already generated its response before a required
        // tool choice can be rejected. A rejected choice has no step-end event.
        onLanguageModelCallEnd({ usage }: { usage: LanguageModelUsage }) {
            if (reported) return
            const counters = reportedTokens(config.provider, usage)
            reported = { ...counters, totalTokens: count(usage.totalTokens) }
            onUsage?.(counters)
        },
        settleUsage() { settle?.(reported) },
    }
}

/** Never follow redirects with the service credential. */
async function boundedFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const response = await fetch(input, { ...init, redirect: "manual" })
    if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel()
        throw aiFailure("ai_endpoint_redirect")
    }
    const reader = response.body?.getReader()
    if (!reader) return response

    const chunks: Uint8Array[] = []
    let size = 0
    try {
        for (;;) {
            const chunk = await reader.read()
            if (chunk.done) break
            size += chunk.value.length
            if (size > MAX_RESPONSE_BYTES) {
                await reader.cancel()
                throw aiFailure("ai_response_too_large")
            }
            chunks.push(chunk.value)
        }
    } finally {
        reader.releaseLock()
    }

    const headers = new Headers(response.headers)
    headers.delete("content-length")
    headers.delete("content-encoding")
    return new Response(Buffer.concat(chunks).toString("utf8"), {
        status: response.status,
        statusText: response.statusText,
        headers,
    })
}
