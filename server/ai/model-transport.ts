import { createAnthropic } from "@ai-sdk/anthropic"
import { createDeepSeek } from "@ai-sdk/deepseek"
import { createOpenAI } from "@ai-sdk/openai"
import { createOpenAICompatible } from "@ai-sdk/openai-compatible"
import { aiFailure } from "./failure.js"
import type { ModelPolicy } from "./model-policy.js"
import type { AiConfig } from "./schemas/configuration.js"

export type UsageObserver = (tokens: { inputTokens?: number; outputTokens?: number }) => void
type Usage = Parameters<UsageObserver>[0] & { totalTokens?: number }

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
    beforeSend?: (bytes: number) => void
    onDispatch?: (bytes: number) => void
    onUsage?: UsageObserver
}

// Every model operation has exactly one permitted HTTP request, including tests, repairs and description batches.
export function createModelRequest(config: AiConfig, { policy, maxOutputTokens, beforeSend, onDispatch, onUsage }: RequestOptions) {
    const limit = maxOutputTokens ?? (policy?.limitsTokens ? WORKSPACE_OUTPUT_RESERVE : undefined)
    let sent = false
    let settle: ReturnType<ModelPolicy["reserve"]> | undefined
    let reported: Usage | undefined
    const model = languageModel(config, (input, init) => {
        if (sent || typeof init?.body !== "string") throw aiFailure("ai_invalid_response")
        sent = true
        init.signal?.throwIfAborted()
        const bytes = Buffer.byteLength(init.body, "utf8")
        beforeSend?.(bytes)
        settle = policy?.reserve(input instanceof Request ? input.url : String(input), bytes, limit ?? WORKSPACE_OUTPUT_RESERVE)
        onDispatch?.(bytes)
        return boundedFetch(input, init)
    })
    return {
        model,
        maxOutputTokens: limit,
        onStepEnd({ usage }: { usage: Usage }) {
            reported = usage
            onUsage?.(usage)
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
