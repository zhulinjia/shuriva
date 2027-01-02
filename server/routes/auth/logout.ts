import type { FastifyRequest, FastifyReply } from "fastify"
import { readSessionScope, SESSION_COOKIE } from "../../http/request-access.js"
import type { Application } from "../../application.js"

export async function logout(request: FastifyRequest, reply: FastifyReply, { sessions, diagnostics, sources }: Pick<Application, "sessions" | "diagnostics" | "sources">) {
    sessions.logout(request.cookies[SESSION_COOKIE])
    const session = readSessionScope(request)
    if (session) diagnostics.clearSession(session)
    sources.api.pages.prune(key => key !== session)
    reply.clearCookie(SESSION_COOKIE, { path: "/" })
    return { ok: true }
}
