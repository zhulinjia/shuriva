import type { FastifyRequest } from "fastify"
import { runtimeRecordedSchema, runtimeReportSchema } from "../../../shared/schemas/log-center.js"
import type { Application } from "../../application.js"
import { idParamsSchema } from "../../http/schemas/request.js"
import { parseInput } from "../../http/validation.js"

export function recordRuntime(request: FastifyRequest, { logs, workspaces }: Pick<Application, "logs" | "workspaces">) {
    const { id } = parseInput(idParamsSchema, request.params, "无效的工作台。")
    const { revision, code, componentId, parentRequestId } = parseInput(runtimeReportSchema, request.body, "无效的运行事件。")
    workspaces.assertRevision(id, revision)
    logs.runtime(id, code, componentId, parentRequestId)
    return runtimeRecordedSchema.parse({ ok: true })
}
