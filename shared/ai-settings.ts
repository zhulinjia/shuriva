import type { AiModel, AiProvider } from "./schemas/ai-settings.js"

// Model examples verified against the providers' official documentation on 2026-11-10.
// They remain editable because model availability depends on the account and service.
export const AI_PROVIDER_PRESETS = {
    deepseek: {
        label: "DeepSeek",
        baseUrl: "https://api.deepseek.com",
        defaultModel: "deepseek-flash",
        models: ["deepseek-flash"],
        protocol: "OpenAI Chat Completions",
    },
    openai: {
        label: "OpenAI",
        baseUrl: "https://api.openai.com/v1",
        defaultModel: "gpt-5.4-mini",
        models: ["gpt-5.4-mini", "gpt-5.4"],
        protocol: "OpenAI Chat Completions",
    },
    anthropic: {
        label: "Claude",
        baseUrl: "https://api.anthropic.com/v1",
        defaultModel: "claude-sonnet-5-5",
        models: ["claude-sonnet-5-5", "claude-haiku-5-5", "claude-opus-5-5"],
        protocol: "Anthropic Messages",
    },
    custom: {
        label: "自定义（OpenAI 兼容）",
        baseUrl: "",
        defaultModel: "",
        models: [],
        protocol: "OpenAI Chat Completions",
    },
} as const satisfies Record<
    AiProvider,
    { label: string; baseUrl: string; defaultModel: string; models: readonly string[]; protocol: string }
>

const MODEL_LABELS: Record<string, string> = {
    "deepseek-flash": "DeepSeek Flash",
    "gpt-5.4-mini": "GPT-5.4 mini",
    "gpt-5.4": "GPT-5.4",
    "claude-sonnet-5-5": "Claude Sonnet 5.5",
    "claude-haiku-5-5": "Claude Haiku 5.5",
    "claude-opus-5-5": "Claude Opus 5.5",
}

export function aiModelLabel(id: string): string {
    return Object.hasOwn(MODEL_LABELS, id) ? MODEL_LABELS[id]! : id.slice(0, 80).replace(/[\uD800-\uDBFF]$/, "")
}

/** Legacy configurations retain their selected model. Additional presets start disabled. */
export function initialAiModels(provider: AiProvider, savedModel?: string): AiModel[] {
    const ids: string[] = [...AI_PROVIDER_PRESETS[provider].models]
    if (savedModel && !ids.includes(savedModel)) ids.push(savedModel)
    return ids.map((id) => ({
        id,
        label: aiModelLabel(id),
        enabled: savedModel === undefined || id === savedModel,
    }))
}
