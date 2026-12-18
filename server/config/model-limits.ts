import { isHttpsOrigin } from "./https-origin.js"

export class ModelConfigError extends Error {}

function limit(value: string | undefined, name: string) {
    if (value === undefined) return
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) {
        throw new ModelConfigError(name + " 必须为非负安全整数。")
    }
    return Number(value)
}

function origin(item: string) {
    const value = item.trim()
    if (!isHttpsOrigin(value)) {
        throw new ModelConfigError("SHURIVA_AI_ALLOWED_ORIGINS 只接受逗号分隔的 HTTPS 来源，不带路径或尾斜线。")
    }
    return value
}

export function modelLimits(env: NodeJS.ProcessEnv) {
    const allow = env.SHURIVA_AI_ALLOWED_ORIGINS
    return {
        allowedOrigins: allow === undefined ? undefined : allow.trim() ? allow.split(",").map(origin) : [],
        dailyRequests: limit(env.SHURIVA_AI_DAILY_REQUESTS, "SHURIVA_AI_DAILY_REQUESTS"),
        dailyTokens: limit(env.SHURIVA_AI_DAILY_TOKENS, "SHURIVA_AI_DAILY_TOKENS"),
    }
}
