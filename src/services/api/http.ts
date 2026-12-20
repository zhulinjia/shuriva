import { REQUEST_LOG_HEADER } from "@shared/log-headers"
import { TRANSFORM_HEADER, TRANSFORM_PROTOCOL } from "@shared/schemas/browser-transform"
import type { assistantErrorSchema, AssistantError } from "@shared/schemas/assistant-error"
import { browserSession } from "./session-lifecycle.js"
import { syncServerCalendar } from "./server-calendar.js"

export class ApiError extends Error {
    status: number
    code?: string
    readonly assistant?: AssistantError
    logRequestId?: string
    constructor(status: number, message: string, code?: string, assistant?: ApiError["assistant"]) {
        super(message)
        this.name = "ApiError"
        this.status = status
        this.code = code
        this.assistant = assistant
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
    assistant?: typeof assistantErrorSchema
    response?: ResponseContract<T>
}

async function request<T>(path: string, options: RequestOptions<unknown>, read: (response: Response) => Promise<T>): Promise<T> {
    const generation = browserSession.generation
    const response = await fetch(`/api${path}`, {
        method: options.method ?? "GET",
        credentials: "same-origin",
        signal: options.signal,
        headers: { ...options.headers, [TRANSFORM_HEADER]: TRANSFORM_PROTOCOL, "x-shuriva-request": "1", ...(options.body === undefined ? {} : { "content-type": "application/json" }) },
        ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    }).catch((error: unknown) => {
        if (options.signal?.aborted) throw error
        throw new ApiError(0, "无法连接 Shuriva 服务，请检查网络后重试。", "network_error")
    })
    if (response.ok) {
        const output = await read(response)
        // A completed write or download can outlive its browser session.
        if (generation !== browserSession.generation) throw new DOMException("Session changed", "AbortError")
        syncServerCalendar(response.headers)
        return output
    }
    const result: unknown = await response.json().catch((error: unknown) => {
        if (options.signal?.aborted) throw error
        return null
    })
    if (response.status === 401 && path !== "/auth/login" && path !== "/auth/session") browserSession.expire(generation)
    if (options.assistant) {
        const details = options.assistant.safeParse(result)
        if (details.success) throw new ApiError(response.status, details.data.error, details.data.code, details.data)
        throw new ApiError(response.status, response.status === 401 ? "登录已失效，请重新登录。" : "助手暂时无法处理请求，请稍后重试。")
    }
    const message =
        typeof result === "object" && result && "error" in result && typeof result.error === "string" ? result.error : "请求失败"
    const code = typeof result === "object" && result && "code" in result && typeof result.code === "string" ? result.code : undefined
    const error = new ApiError(response.status, message, code)
    error.logRequestId = response.headers.get(REQUEST_LOG_HEADER) ?? undefined
    throw error
}

export function apiBlob(path: string, body: unknown, signal: AbortSignal) {
    return request(path, { method: "POST", body, signal }, (response) => response.blob())
}

export async function api<T>(path: string, options: RequestOptions<T> = {}): Promise<T> {
    const result: unknown = await request(path, options, (response) => response.json().catch((error: unknown) => {
        if (options.signal?.aborted) throw error
        throw new ApiError(502, "服务端返回了无效的 JSON，请重试。", "invalid_response")
    }))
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
