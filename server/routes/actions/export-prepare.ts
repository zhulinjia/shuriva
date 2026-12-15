import type { FastifyRequest } from "fastify"
import { actionParamsSchema } from "../../../shared/schemas/action-binding.js"
import { exportPrepareSchema } from "../../../shared/schemas/workflow.js"
import type { PageExport } from "../../actions/page-export.js"
import type { SessionService } from "../../auth/session.js"
import { parseInput } from "../../http/validation.js"
import { actionCaller } from "./caller.js"
import { ServiceError } from "../../errors.js"

export function prepareExport(request: FastifyRequest, pages: PageExport | undefined, sessions: SessionService) {
    if (!pages) throw new ServiceError("forbidden", "当前未开放导出。")
    const location = parseInput(actionParamsSchema, request.params, "无效的操作引用。")
    const { offerColumns, ...input } = parseInput(exportPrepareSchema, request.body, "请检查导出范围和确认信息。")
    return pages.prepare(location, input, actionCaller(request, sessions), offerColumns)
}
