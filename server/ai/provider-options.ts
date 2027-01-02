import { createAnthropic } from "@ai-sdk/anthropic"
import { createDeepSeek } from "@ai-sdk/deepseek"
import { createOpenAI } from "@ai-sdk/openai"
import { createOpenAICompatible } from "@ai-sdk/openai-compatible"
import { type generateText, type LanguageModel, stepCountIs } from "ai"
import type { AiProvider } from "../../shared/schemas/ai-settings.js"

const sourceLimits = { fill_descriptions: 8_192, fill_dictionary: 2_048 }
export type SourceTool = keyof typeof sourceLimits
type Purpose = "workspace" | "connection" | SourceTool
type GenerationOptions = Pick<Parameters<typeof generateText>[0], "providerOptions" | "temperature">
type Settings = { baseURL: string; apiKey: string; fetch: typeof globalThis.fetch }
type Adapter = {
    workspace: "native" | "structured" | "catalog"
    connection: "native" | "structured"
    connectionTokens: number
    chat(settings: Settings, model: string): LanguageModel
    generation?(purpose: Purpose, parallel: boolean): GenerationOptions
    parallelToolCalls?: boolean
    fillsMissingUsageWithZero?: boolean
}

// Only the configured adapter selects the wire protocol and its SDK options.
// Model aliases, endpoint paths and prompt contents cannot grant capabilities.
export const providerAdapters: Readonly<Record<AiProvider, Readonly<Adapter>>> = {
    deepseek: {
        workspace: "native", connection: "native", connectionTokens: 2_048,
        chat: (settings, model) => createDeepSeek(settings).chat(model),
        generation: purpose => ({
            providerOptions: { deepseek: { thinking: { type: "disabled" } } },
            ...(purpose !== "connection" && { temperature: 0 }),
        }),
        parallelToolCalls: true,
        fillsMissingUsageWithZero: true,
    },
    openai: {
        parallelToolCalls: true,
        workspace: "native", connection: "structured", connectionTokens: 2_048,
        chat: (settings, model) => createOpenAI(settings).chat(model),
        generation: (purpose, parallel) => purpose === "connection" ? {} : {
            providerOptions: { openai: { parallelToolCalls: parallel, strictJsonSchema: false } },
        },
    },
    anthropic: {
        workspace: "structured", connection: "structured", connectionTokens: 2_048,
        chat: (settings, model) => createAnthropic(settings).chat(model),
    },
    custom: {
        workspace: "catalog", connection: "native", connectionTokens: 256,
        chat: (settings, model) => createOpenAICompatible({ ...settings, name: "shuriva" }).chatModel(model),
    },
}

export function providerRequest(provider: AiProvider, purpose: Purpose, remaining?: number, parallel = false) {
    const adapter = providerAdapters[provider]
    const protocol = purpose === "connection" || purpose === "workspace" ? adapter[purpose] : "native"
    const allowBatch = parallel && purpose === "workspace" && protocol === "native" && !!adapter.parallelToolCalls
    const maxOutputTokens = purpose === "workspace" ? remaining : purpose === "connection" ? adapter.connectionTokens
        : Math.min(sourceLimits[purpose], remaining ?? Infinity)
    return {
        protocol, maxOutputTokens, allowBatch,
        // Subsequent decisions, corrections and validated metadata batches belong to the turn.
        generation: { ...adapter.generation?.(purpose, allowBatch), maxRetries: 0, stopWhen: stepCountIs(1) },
    }
}
