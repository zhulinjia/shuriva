import type { FastifyRequest } from "fastify"
import { revokeOtherSessionsInputSchema, revokedSessionsSchema } from "../../../shared/schemas/session.js"
import type { SessionService } from "../../auth/session.js"
import { SESSION_COOKIE } from "../../http/request-access.js"
import { parseInput } from "../../http/validation.js"

export async function revokeOtherSessions(request: FastifyRequest, sessions: SessionService) {
    parseInput(revokeOtherSessionsInputSchema, request.body, "This operation takes no input")
    return revokedSessionsSchema.parse({ revoked: sessions.revokeOthers(request.cookies[SESSION_COOKIE]) })
}
