import type { FastifyRequest, FastifyReply } from "fastify"
import { parseInput } from "../../http/validation.js"
import type { DatasourceService } from "../../datasources/service.js"
import type { SessionService } from "../../auth/session.js"
import { withDatasourceSession } from "./session.js"
import { withRequestSignal } from "../../http/request-signal.js"
import { apiGraphqlImportSchema } from "../../../shared/schemas/api-source.js"

export function discoverGraphql(request: FastifyRequest, sources: DatasourceService, sessions: SessionService, reply: FastifyReply) {
    const input = parseInput(apiGraphqlImportSchema, request.body, "请检查 GraphQL 来源与 Schema。")
    return withDatasourceSession(request, sessions, () => withRequestSignal(reply, signal => sources.api.discover(input, signal)))
}
