import { createAnthropic } from "@ai-sdk/anthropic"
import { createDeepSeek } from "@ai-sdk/deepseek"
import { createOpenAI } from "@ai-sdk/openai"
import { createOpenAICompatible } from "@ai-sdk/openai-compatible"
import { generateText, Output, stepCountIs, ToolChoiceViolationError } from "ai"
import type { AiConnectionResult } from "../../src/shared/ai-settings.js"
import type { AiConfig } from "./contracts.js"
import { aiFailure, classifyAiFailure } from "./failure.js"
import { CONNECTION_TEST_SYSTEM_PROMPT, WORKSPACE_SYSTEM_PROMPT } from "./prompt.js"
import { confirmModelConnection, connectionReplySchema } from "./tools/confirm-model-connection.js"
import { submitCountEdit } from "./tools/count-edit.js"
import { submitWorkspaceDraft, submitWorkspaceDraftWithInteractions } from "./tools/submit-workspace-draft.js"
import type { ModelOutputContract, WorkspaceToolRuntime } from "./tools/types.js"
import { MAX_WORKSPACE_TOOL_CALLS } from "./workspace-tools.js"

const MAX_RESPONSE_BYTES = 2_000_000
export const WORKSPACE_GENERATION_TIMEOUT_MS = 45_000
const CONNECTION_TEST_TIMEOUT_MS = 15_000

function createLanguageModel(config: AiConfig, beforeSend?: () => void) {
    const settings = {
        baseURL: config.baseUrl.replace(/\/+$/, ""),
        apiKey: config.apiKey,
        fetch(input: RequestInfo | URL, init?: RequestInit) {
            beforeSend?.()
            return boundedFetch(input, init)
        },
    }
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

/** Both AI operations share response limits and never follow redirects with a credential. */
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

async function requestModelOutput<Input>(
    config: AiConfig,
    options: {
        system: string
        prompt: string
        contract: ModelOutputContract<string, Input>
        timeoutMs: number
        invalid: "ai_invalid_workspace" | "ai_invalid_response"
        maxOutputTokens?: number
        signal?: AbortSignal
        toolRuntime?: WorkspaceToolRuntime
        beforeSend?: () => void
    },
): Promise<unknown> {
    const deadline = AbortSignal.timeout(options.timeoutMs)
    const signal = options.signal ? AbortSignal.any([deadline, options.signal]) : deadline
    const runtime = options.toolRuntime
    let malformedCall = false
    try {
        const request = {
            model: createLanguageModel(config, options.beforeSend),
            system: options.system,
            prompt: options.prompt,
            ...(options.maxOutputTokens === undefined ? {} : { maxOutputTokens: options.maxOutputTokens }),
            maxRetries: 0,
            abortSignal: signal,
        }
        const { name, tool } = options.contract
        if (config.provider === "deepseek" || config.provider === "custom") {
            const result = await generateText({
                ...request,
                tools: { [name]: tool },
                toolChoice: { type: "tool", toolName: name },
                // DeepSeek Chat Completions only accepts forced tool choice with thinking disabled.
                providerOptions: config.provider === "deepseek" ? { deepseek: { thinking: { type: "disabled" } } } : undefined,
            })
            const [draft] = result.toolCalls
            if (result.toolCalls.length !== 1 || !draft || draft.toolName !== name || draft.invalid) {
                throw aiFailure(options.invalid)
            }
            return draft.input
        }

        const result = await generateText({
            ...request,
            output: Output.object({ schema: tool.inputSchema, name, description: tool.description }),
            ...(runtime && {
                tools: runtime.tools,
                toolCallConcurrency: 1,
                stopWhen: [stepCountIs(MAX_WORKSPACE_TOOL_CALLS + 1), () => malformedCall || runtime.wasExceeded()],
                prepareStep: () => (runtime.exhausted() ? { activeTools: [], toolChoice: "none" as const } : undefined),
                onStepEnd: ({ toolCalls }) => {
                    const invalid = toolCalls.find((call) => call.invalid || !Object.hasOwn(runtime.tools, call.toolName))
                    if (invalid) {
                        malformedCall = true
                        runtime.reportMalformed(invalid.toolName)
                    }
                },
            }),
            // The workspace document allows omitted fields with defaults. Zod validates them locally.
            providerOptions:
                config.provider === "openai"
                    ? { openai: { strictJsonSchema: false, ...(runtime && { parallelToolCalls: false }) } }
                    : undefined,
        })
        if (malformedCall) throw aiFailure("ai_invalid_tool_call")
        if (runtime?.wasExceeded()) throw aiFailure("ai_tool_budget_exhausted")
        return result.output
    } catch (error) {
        if (signal.aborted) throw classifyAiFailure(error, signal)
        if (malformedCall) throw aiFailure("ai_invalid_tool_call")
        if (runtime?.wasExceeded()) throw aiFailure("ai_tool_budget_exhausted")
        if (ToolChoiceViolationError.isInstance(error)) {
            if (runtime?.exhausted() && error.toolChoice.type === "none") {
                const call = error.content.find((part) => part.type === "tool-call")
                runtime.reportBudgetExceeded(call?.toolName)
                throw aiFailure("ai_tool_budget_exhausted")
            }
            throw aiFailure(options.invalid)
        }
        throw classifyAiFailure(error, signal)
    }
}

export function requestWorkspace(
    config: AiConfig,
    context: unknown,
    system = WORKSPACE_SYSTEM_PROMPT,
    options: { signal?: AbortSignal; interactiveDraft?: boolean; countEdit?: boolean; toolRuntime?: WorkspaceToolRuntime; beforeSend?: () => void } = {},
): Promise<unknown> {
    const request = {
        system,
        prompt: JSON.stringify(context),
        timeoutMs: WORKSPACE_GENERATION_TIMEOUT_MS,
        invalid: "ai_invalid_workspace" as const,
        signal: options.signal,
        toolRuntime: options.toolRuntime,
        beforeSend: options.beforeSend,
    }
    if (options.countEdit) return requestModelOutput(config, { ...request, contract: submitCountEdit })
    return options.interactiveDraft
        ? requestModelOutput(config, { ...request, contract: submitWorkspaceDraftWithInteractions })
        : requestModelOutput(config, { ...request, contract: submitWorkspaceDraft })
}

/** A cancellation signal can shorten the test, but cannot extend its service deadline. */
export async function testAiConnection(config: AiConfig, signal?: AbortSignal): Promise<AiConnectionResult> {
    const started = performance.now()
    const output = await requestModelOutput(config, {
        system: CONNECTION_TEST_SYSTEM_PROMPT,
        prompt: JSON.stringify({ purpose: "connection_test" }),
        contract: confirmModelConnection,
        timeoutMs: CONNECTION_TEST_TIMEOUT_MS,
        invalid: "ai_invalid_response",
        maxOutputTokens: config.provider === "custom" ? 256 : 2_048,
        signal,
    })
    if (!connectionReplySchema.safeParse(output).success) throw aiFailure("ai_invalid_response")
    return { ok: true, provider: config.provider, model: config.model, elapsedMs: Math.round(performance.now() - started) }
}
