import type { JSONSchema7, LanguageModelUsage } from "ai"
import { modelToolSchema, type RequestSizes, type TokenUsage } from "../../shared/schemas/assistant-trace.js"
import { aiFailure } from "./failure.js"
import type { ModelPolicy } from "./model-policy.js"
import { providerAdapters } from "./provider-options.js"
import type { AiConfig } from "./schemas/configuration.js"

export type UsageObserver = (tokens: TokenUsage) => void

function count(value?: number) {
    return value !== undefined && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

// The SDK exposes the provider's raw usage object, which may contain arbitrary
// metadata. Keep only validated counters, distinguishing absent counters from zero.
function reportedTokens(usage: LanguageModelUsage, fillsMissingUsageWithZero = false): TokenUsage {
    const raw = fillsMissingUsageWithZero ? usage.raw : undefined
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

type Contract = { name: string; parameters?: JSONSchema7 }
type Wire = NonNullable<RequestSizes["wire"]>
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value))

// Catalog adapters serialize their own list in the user message. Read the trusted
// list directly, never parse an instruction or a tool result as a declaration.
function contractSizes(protocol: Wire["protocol"], catalog: readonly Contract[]): Wire {
    const result: Wire = { protocol, tools: [] }
    for (const entry of catalog) {
        const name = modelToolSchema.safeParse(entry.name).data
        if (!name) continue
        result.tools.push(name)
        const fields = entry.parameters?.properties
        if (name === "propose_workspace" && fields?.candidate) result.candidateBytes = bytes(fields.candidate)
        if (name === "check_workspace" && fields?.candidate) result.checkBytes = bytes(fields.candidate)
    }
    return result
}

// Count only serialized sections. Never retain messages, URLs or headers.
function requestSizes(body: string, catalogBytes: number, protocol: Wire["protocol"], catalog?: readonly Contract[],
    published?: RequestOptions["published"]): RequestSizes | undefined {
    const request = JSON.parse(body)
    if (!Array.isArray(request.messages)) return
    const system = (m: { role: string }) => m.role === "system" || m.role === "developer"
    const native: { function?: Contract }[] = Array.isArray(request.tools) ? request.tools : []
    published?.(request.tools ?? request.output_config?.format ?? request.response_format ?? [])
    return {
        ...(catalog && { wire: contractSizes(protocol, protocol === "native" ?
            native.flatMap(t => t.function ? [t.function] : []) : catalog) }),
        toolBytes: bytes(request.tools ?? request.output_config?.format ?? request.response_format ?? []) + catalogBytes,
        systemBytes: bytes(request.system ?? request.messages.filter(system)),
        contextBytes: Math.max(0, bytes(request.messages.filter((m: { role: string }) => !system(m))) - catalogBytes),
    }
}

const MAX_RESPONSE_BYTES = 2_000_000
const WORKSPACE_OUTPUT_RESERVE = 8_192

type RequestOptions = {
    published?(tools: unknown): void
    toolCatalog?: readonly Contract[]
    policy?: ModelPolicy
    maxOutputTokens?: number
    catalogBytes?: number
    beforeSend?: (bytes: number) => void
    onDispatch?: (bytes: number, sizes?: RequestSizes) => void
    onUsage?: UsageObserver
}

// Every model operation has exactly one permitted HTTP request, including tests, repairs and description batches.
export function createModelRequest(config: AiConfig, { policy, maxOutputTokens, catalogBytes = 0, toolCatalog, beforeSend, onDispatch, onUsage, published }: RequestOptions) {
    const limit = maxOutputTokens ?? (policy?.limitsTokens ? WORKSPACE_OUTPUT_RESERVE : undefined)
    let sent = false
    let settle: ReturnType<ModelPolicy["reserve"]> | undefined
    let reported: (TokenUsage & { totalTokens?: number }) | undefined
    const adapter = providerAdapters[config.provider]
    const send: typeof globalThis.fetch = (input, init) => {
        if (sent || typeof init?.body !== "string") throw aiFailure("ai_invalid_response")
        sent = true
        init.signal?.throwIfAborted()
        const bytes = Buffer.byteLength(init.body, "utf8")
        beforeSend?.(bytes)
        settle = policy?.reserve(input instanceof Request ? input.url : String(input), bytes, limit ?? WORKSPACE_OUTPUT_RESERVE)
        onDispatch?.(bytes, requestSizes(init.body, catalogBytes, adapter.workspace, toolCatalog, published))
        return boundedFetch(input, init)
    }
    return {
        model: adapter.chat({ baseURL: config.baseUrl.replace(/\/+$/, ""), apiKey: config.apiKey, fetch: send }, config.model),
        maxOutputTokens: limit,
        // The provider has already generated its response before a required
        // tool choice can be rejected. A rejected choice has no step-end event.
        onLanguageModelCallEnd({ usage }: { usage: LanguageModelUsage }) {
            if (reported) return
            const counters = reportedTokens(usage, adapter.fillsMissingUsageWithZero)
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
