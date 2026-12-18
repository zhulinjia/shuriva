import type { FastifyReply, FastifyRequest } from "fastify"
import { connectionChangeSchema } from "../../../shared/schemas/datasource-maintenance.js"
import type { Application } from "../../application.js"
import type { SessionService } from "../../auth/session.js"
import { withRequestSignal } from "../../http/request-signal.js"
import { idParamsSchema } from "../../http/schemas/request.js"
import { parseInput } from "../../http/validation.js"
import { withDatasourceSession } from "./session.js"

export function connectionDetails(request: FastifyRequest, connections: Application["connections"], sessions: SessionService) {
    const { id } = parseInput(idParamsSchema, request.params, "无效的数据源。")
    return withDatasourceSession(request, sessions, async () => connections.details(id))
}

export function checkConnection(
    request: FastifyRequest, reply: FastifyReply, connections: Application["connections"], sessions: SessionService, operation: "test" | "save",
) {
    const { id } = parseInput(idParamsSchema, request.params, "无效的数据源。")
    const input = parseInput(connectionChangeSchema, request.body, "请检查连接配置。")
    return withDatasourceSession(request, sessions, assertCurrent =>
        withRequestSignal(reply, signal => connections[operation](id, input, assertCurrent, signal)))
}
