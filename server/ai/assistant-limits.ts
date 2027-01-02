import { ModelConfigError } from "../config/model-limits.js"

export type AssistantLimits = {
    toolCalls: number | null
    modelRequests: number | null
    timeoutSeconds: number
    explanationSeconds: number
    explanationTokens: number
    repairs: number | null
    inputTokens: number | null
    outputTokens: number | null
    stallLimit: number
    promptKiB: number
    requestKiB: number
    toolInputBytes: number
    toolOutputBytes: number
    totalToolOutputBytes: number
}

// An unset call count leaves the turn bounded by progress, time and bytes.
export const defaultAssistantLimits: AssistantLimits = Object.freeze({
    toolCalls: null,
    modelRequests: null,
    timeoutSeconds: 180,
    explanationSeconds: 8,
    explanationTokens: 512,
    repairs: null,
    inputTokens: null,
    outputTokens: null,
    stallLimit: 2,
    promptKiB: 128,
    requestKiB: 4096,
    toolInputBytes: 100_000,
    toolOutputBytes: 64_000,
    totalToolOutputBytes: 192_000,
})

// Background source annotation has no interactive proposal or review to reserve.
export const defaultDescriptionLimits = Object.freeze({ ...defaultAssistantLimits, timeoutSeconds: 90, requestKiB: 1024 })

export const assistantLimitEnvironment = {
    toolCalls: "SHURIVA_AI_TOOL_CALLS",
    modelRequests: "SHURIVA_AI_MODEL_REQUESTS",
    timeoutSeconds: "SHURIVA_AI_TIMEOUT_SECONDS",
    explanationSeconds: "SHURIVA_AI_EXPLANATION_SECONDS",
    explanationTokens: "SHURIVA_AI_EXPLANATION_TOKENS",
    inputTokens: "SHURIVA_AI_INPUT_TOKENS",
    outputTokens: "SHURIVA_AI_OUTPUT_TOKENS",
    repairs: "SHURIVA_AI_REPAIRS",
    stallLimit: "SHURIVA_AI_STALL_LIMIT",
    promptKiB: "SHURIVA_AI_PROMPT_KIB",
    requestKiB: "SHURIVA_AI_REQUEST_KIB",
    toolInputBytes: "SHURIVA_AI_TOOL_INPUT_BYTES",
    toolOutputBytes: "SHURIVA_AI_TOOL_OUTPUT_BYTES",
    totalToolOutputBytes: "SHURIVA_AI_TOTAL_TOOL_OUTPUT_BYTES",
} as const satisfies Record<keyof AssistantLimits, string>

export function readAssistantLimits(env: NodeJS.ProcessEnv = process.env, defaults = defaultAssistantLimits): AssistantLimits {
    const limits = { ...defaults }
    for (const key of Object.keys(assistantLimitEnvironment) as (keyof AssistantLimits)[]) {
        const name = assistantLimitEnvironment[key]
        const value = env[name]
        if (value === undefined || key === "repairs" && !value.trim()) continue
        const parsed = Number(value)
        if (!/^\d+$/.test(value) || !Number.isSafeInteger(parsed) || (parsed === 0 && key !== "repairs")) {
            throw new ModelConfigError(name + (key === "repairs" ? " 必须为非负安全整数。" : " 必须为正安全整数。"))
        }
        // Node treats overflowing timer delays as 1 ms.
        if ((key === "timeoutSeconds" || key === "explanationSeconds") && parsed * 1000 > 2 ** 31 - 1) {
            throw new ModelConfigError(name + " 超出计时器支持的秒数上限。")
        }
        if ((key === "promptKiB" || key === "requestKiB") && !Number.isSafeInteger(parsed * 1024)) {
            throw new ModelConfigError(name + " 换算为字节后超出安全整数范围。")
        }
        limits[key] = parsed
    }
    return Object.freeze(limits)
}
