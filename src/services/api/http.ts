import { browserSession } from "./session-lifecycle.js"

export class ApiError extends Error {
    status: number
    code?: string
    constructor(status: number, message: string, code?: string) {
        super(message)
        this.name = "ApiError"
        this.status = status
        this.code = code
    }
}

type ResponseContract<T> = {
    schema: { safeParse(value: unknown): { success: true; data: T } | { success: false } }
    message: string
}

type RequestOptions<T> = {
    method?: string
    body?: unknown
    signal?: AbortSignal
    headers?: Record<string, string>
    response?: ResponseContract<T>
}

export async function api<T>(path: string, options: RequestOptions<T> = {}): Promise<T> {
    const generation = browserSession.generation
    const response = await fetch(`/api${path}`, {
        method: options.method ?? "GET",
        credentials: "same-origin",
        signal: options.signal,
        headers: { ...options.headers, "x-shuriva-request": "1", ...(options.body === undefined ? {} : { "content-type": "application/json" }) },
        ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    }).catch((error: unknown) => {
        if (options.signal?.aborted) throw error
        throw new ApiError(0, "无法连接 Shuriva 服务，请检查网络后重试。", "network_error")
    })
    const result: unknown = await response.json().catch((error: unknown) => {
        if (options.signal?.aborted) throw error
        if (response.ok) throw new ApiError(502, "服务端返回了无效的 JSON，请重试。", "invalid_response")
        return null
    })
    // A completed write can outlive its browser session. Its response belongs to the previous cache.
    if (response.ok && generation !== browserSession.generation) throw new DOMException("Session changed", "AbortError")
    if (!response.ok) {
        if (response.status === 401 && path !== "/auth/login" && path !== "/auth/session") browserSession.expire(generation)
        const message =
            typeof result === "object" && result && "error" in result && typeof result.error === "string" ? result.error : "请求失败"
        const code = typeof result === "object" && result && "code" in result && typeof result.code === "string" ? result.code : undefined
        throw new ApiError(response.status, message, code)
    }
    if (result === null || typeof result !== "object") throw new ApiError(502, "服务端返回了无法读取的数据。", "invalid_response")
    if (options.response) return decodeResponse(result, options.response)
    return result as T
}

export function apiErrorMessage(error: unknown, fallback: string): string {
    return error instanceof ApiError ? error.message : fallback
}

/** Decode successful JSON at the endpoint boundary, before it can enter a query cache. */
export function decodeResponse<T>(value: unknown, { schema, message }: ResponseContract<T>): T {
    const parsed = schema.safeParse(value)
    if (!parsed.success) throw new ApiError(502, message, "invalid_response")
    return parsed.data
}
