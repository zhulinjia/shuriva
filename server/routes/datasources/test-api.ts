import type { FastifyRequest, FastifyReply } from "fastify"
import { parseInput } from "../../http/validation.js"
import type { DatasourceService } from "../../datasources/service.js"
import type { SessionService } from "../../auth/session.js"
import { withDatasourceSession } from "./session.js"
import { withRequestSignal } from "../../http/request-signal.js"
import { apiTestSchema } from "../../../shared/schemas/api-source.js"

export function testApi(request: FastifyRequest, sources: DatasourceService, sessions: SessionService, reply: FastifyReply) {
    const input = parseInput(apiTestSchema, request.body, "请检查参数并确认只读测试。")
    return withDatasourceSession(request, sessions, () => withRequestSignal(reply, signal => sources.api.test(input, signal)))
}
