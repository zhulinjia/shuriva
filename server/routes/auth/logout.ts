import type { FastifyRequest, FastifyReply } from "fastify"
import { SESSION_COOKIE } from "../../http/request-access.js"
import type { SessionService } from "../../auth/session.js"

export async function logout(request: FastifyRequest, reply: FastifyReply, sessions: SessionService) {
    sessions.logout(request.cookies[SESSION_COOKIE])
    reply.clearCookie(SESSION_COOKIE, { path: "/" })
    return { ok: true }
}
