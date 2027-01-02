import type { FastifyRequest } from "fastify"
import { revokeOtherSessionsInputSchema, revokedSessionsSchema } from "../../../shared/schemas/session.js"
import type { SessionService } from "../../auth/session.js"
import { readSessionScope, SESSION_COOKIE } from "../../http/request-access.js"
import type { DatasourceService } from "../../datasources/service.js"
import { parseInput } from "../../http/validation.js"

export async function revokeOtherSessions(request: FastifyRequest, sessions: SessionService, sources: DatasourceService) {
    parseInput(revokeOtherSessionsInputSchema, request.body, "This operation takes no input")
    const revoked = sessions.revokeOthers(request.cookies[SESSION_COOKIE])
    const scope = readSessionScope(request)
    sources.api.pages.prune(session => session === scope)
    return revokedSessionsSchema.parse({ revoked })
}
