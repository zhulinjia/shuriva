import type { FastifyRequest, FastifyReply } from "fastify"
import { loginSchema, type PublicSession } from "../../../shared/schemas/session.js"
import { SESSION_COOKIE } from "../../http/request-access.js"
import { SESSION_DURATION_MS, type SessionService } from "../../auth/session.js"
import { parseInput } from "../../http/validation.js"

export async function login(request: FastifyRequest, reply: FastifyReply, sessions: SessionService, secureCookie: boolean, scripts = false) {
    const input = parseInput(loginSchema, request.body, "Invalid credentials")
    const session = await sessions.login(request.ip, input.username, input.password)
    reply.setCookie(SESSION_COOKIE, session.token, {
        httpOnly: true,
        sameSite: "strict",
        secure: secureCookie,
        path: "/",
        maxAge: SESSION_DURATION_MS / 1000,
    })
    return { username: session.username, ...(scripts && { browserTransforms: true as const }) } satisfies PublicSession
}
