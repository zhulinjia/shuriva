import type { FastifyInstance, FastifyRequest } from "fastify"
import { createHash } from "node:crypto"
import { ServiceError } from "../errors.js"
import type { SessionService } from "../auth/session.js"

export const SESSION_COOKIE = "shuriva_session"

/** Called after the API access hook. Never forward the browser token to a query or its logs. */
export function readSessionScope(request: FastifyRequest) {
    const token = request.cookies[SESSION_COOKIE]
    return token ? createHash("sha256").update(token).digest("hex") : undefined
}

function isAllowedOrigin(request: FastifyRequest, configuredOrigin: string | undefined, production: boolean): boolean {
    const origin = request.headers.origin
    if (production) return !!configuredOrigin && origin === configuredOrigin
    if (!origin) return true
    if (configuredOrigin) return origin === configuredOrigin
    try {
        return new URL(origin).host === request.headers.host
    } catch {
        return false
    }
}

/** A session can be revoked while an asynchronous database read is in flight. */
export function assertSessionCurrent(request: FastifyRequest, sessions: SessionService) {
    if (!sessions.isAuthenticated(request.cookies[SESSION_COOKIE])) {
        throw new ServiceError("unauthorized", "Authentication required")
    }
}

export function registerApiAccess(
    app: FastifyInstance,
    sessions: SessionService,
    { prefix, loginPath, allowedOrigin, production = false }: { prefix: string; loginPath: string; allowedOrigin?: string; production?: boolean },
): void {
    const apiRoot = prefix + "/"
    app.addHook("onRequest", async (request, reply) => {
        // Include unknown API paths so the static fallback observes the same access policy.
        const route = request.routeOptions.url ?? request.url.split("?")[0]
        if (!route?.startsWith(apiRoot) && !request.url.startsWith(apiRoot)) return
        reply.header("Cache-Control", "no-store")
        if (!["GET", "HEAD", "OPTIONS"].includes(request.method)) {
            if (request.headers["x-shuriva-request"] !== "1" || !isAllowedOrigin(request, allowedOrigin, production)) {
                throw new ServiceError("forbidden", "Request origin rejected")
            }
        }
        if (route === loginPath) return
        assertSessionCurrent(request, sessions)
    })
    // Body parsing can outlive a session. Recheck before a handler can consume the payload.
    app.addHook("preHandler", async request => {
        const route = request.routeOptions.url
        if (request.body !== undefined && route?.startsWith(apiRoot) && route !== loginPath) {
            assertSessionCurrent(request, sessions)
        }
    })
}
