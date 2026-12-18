import type { FastifyRequest } from "fastify"
import { assistantDiagnosticQuerySchema, assistantDiagnosticsSchema } from "../../../shared/schemas/assistant-diagnostics.js"
import type { Application } from "../../application.js"
import { ServiceError } from "../../errors.js"
import { readSessionScope } from "../../http/request-access.js"
import { idParamsSchema } from "../../http/schemas/request.js"
import { parseInput } from "../../http/validation.js"

export function readTurnDiagnostics(request: FastifyRequest, diagnostics: Application["diagnostics"]) {
    const session = readSessionScope(request)
    const { id } = parseInput(idParamsSchema, request.params, "请核对请求编号。")
    const { traceId } = parseInput(assistantDiagnosticQuerySchema, request.query, "请求参数不正确。")
    const report = session && diagnostics.read(session, id, traceId)
    if (!report) throw new ServiceError("not_found", "本轮处理详情已过期或不可用。")
    return assistantDiagnosticsSchema.parse(report)
}
