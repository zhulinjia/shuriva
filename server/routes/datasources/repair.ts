import type { FastifyReply, FastifyRequest } from "fastify"
import { sourceImpactQuerySchema, sourceRepairSchema } from "../../../shared/schemas/source-repair.js"
import type { Application } from "../../application.js"
import { ServiceError } from "../../errors.js"
import { readSessionScope } from "../../http/request-access.js"
import { withRequestSignal } from "../../http/request-signal.js"
import { idParamsSchema } from "../../http/schemas/request.js"
import { parseInput } from "../../http/validation.js"
import { withDatasourceSession } from "./session.js"

export function sourceRepairRequest(request: FastifyRequest, reply: FastifyReply,
    { repairs, sessions }: Pick<Application, "repairs" | "sessions">, operation: "impact" | "repair") {
    const { id } = parseInput(idParamsSchema, request.params, "无效的数据源。")
    const session = readSessionScope(request)
    if (!session) throw new ServiceError("unauthorized", "请重新登录。")
    return withDatasourceSession(request, sessions, assertCurrent => withRequestSignal(reply, async signal => {
        const actor = { session, assertCurrent, signal }
        if (operation === "impact") {
            const { cursor } = parseInput(sourceImpactQuerySchema, request.query, "请检查分页位置。")
            return repairs.impact(id, cursor ?? 0, actor)
        }
        const input = parseInput(sourceRepairSchema, request.body, "请检查工作台版本和字段映射。")
        return repairs.repair(id, input, actor)
    }))
}
