import type { FastifyInstance, FastifyRequest } from "fastify"
import { ServiceError } from "../errors.js"
import type { SessionService } from "../auth/session.js"

export const SESSION_COOKIE = "shuriva_session"

function isAllowedOrigin(request: FastifyRequest, configuredOrigin: string | undefined): boolean {
    const origin = request.headers.origin
    if (!origin) return true
    if (configuredOrigin) return origin === configuredOrigin
    try {
        return new URL(origin).host === request.headers.host
    } catch {
        return false
    }
}

export function registerApiAccess(
    app: FastifyInstance,
    sessions: SessionService,
    { prefix, loginPath, allowedOrigin }: { prefix: string; loginPath: string; allowedOrigin?: string },
): void {
    const apiRoot = prefix + "/"
    app.addHook("onRequest", async (request) => {
        // Include unknown API paths so the static fallback observes the same access policy.
        const route = request.routeOptions.url ?? request.url.split("?")[0]
        if (!route?.startsWith(apiRoot) && !request.url.startsWith(apiRoot)) return
        if (!["GET", "HEAD", "OPTIONS"].includes(request.method)) {
            if (request.headers["x-shuriva-request"] !== "1" || !isAllowedOrigin(request, allowedOrigin)) {
                throw new ServiceError("forbidden", "Request origin rejected")
            }
        }
        if (route === loginPath) return
        if (!sessions.isAuthenticated(request.cookies[SESSION_COOKIE])) {
            throw new ServiceError("unauthorized", "Authentication required")
        }
    })
}
