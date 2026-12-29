import { parseEnv } from "node:util"
import { assistantLimitEnvironment } from "./ai/assistant-limits.js"

// Local settings are opt-in. An explicit empty origin list also overrides the file.
export function applyLocalEnvironment(environment: NodeJS.ProcessEnv, text: string) {
    const local = parseEnv(text)
    for (const name of [
        "SHURIVA_PRODUCTION", "SHURIVA_ORIGIN", "SHURIVA_SECURE_COOKIE",
        "SHURIVA_AI_ALLOWED_ORIGINS", "SHURIVA_AI_DAILY_REQUESTS", "SHURIVA_AI_DAILY_TOKENS",
        "SHURIVA_AI_EXTENDED_FIELDS", "SHURIVA_AI_SAMPLE_FIELDS",
        ...Object.values(assistantLimitEnvironment),
    ]) {
        const value = local[name]
        if (value !== undefined) environment[name] ??= value
    }
    environment.SHURIVA_BROWSER_TRANSFORMS ??= local.SHURIVA_BROWSER_TRANSFORMS ?? "1"
    environment.SHURIVA_BROWSER_TRANSFORMS_AI ??= local.SHURIVA_BROWSER_TRANSFORMS_AI ?? "1"
    environment.SHURIVA_API_ALLOWED_ORIGINS ??= local.SHURIVA_API_ALLOWED_ORIGINS ?? ""
}
