import type { LoginInput, PublicSession } from "../../../shared/schemas/session.js"
import { api, ApiError, decodeResponse } from "./http.js"

async function readSession(result: unknown): Promise<PublicSession> {
    // An unauthenticated visit only needs the 401 status to show the login page.
    const { publicSessionSchema } = await import("../../../shared/schemas/session.js")
    return decodeResponse(result, { schema: publicSessionSchema, message: "服务端返回了无效的会话。" })
}

export async function getSession(signal?: AbortSignal): Promise<PublicSession | null> {
    try {
        return await api("/auth/session", { signal }).then(readSession)
    } catch (error) {
        if (error instanceof ApiError && error.status === 401) return null
        throw error
    }
}

export const login = (username: string, password: string) =>
    api("/auth/login", { method: "POST", body: { username, password } satisfies LoginInput }).then(readSession)
export const logout = () => api<{ ok: boolean }>("/auth/logout", { method: "POST" })
