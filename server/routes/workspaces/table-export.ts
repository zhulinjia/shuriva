import { logTarget } from "../../http/workspace-log.js"
import type { FastifyReply, FastifyRequest } from "fastify"
import { queryWorkspaceSchema } from "../../../shared/schemas/workspace-requests.js"
import { tableExportRequestSchema } from "../../../shared/schemas/table-export.js"
import type { Application } from "../../application.js"
import type { SessionService } from "../../auth/session.js"
import { ServiceError } from "../../errors.js"
import { assertSessionCurrent, readSessionScope } from "../../http/request-access.js"
import { withRequestSignal } from "../../http/request-signal.js"
import { idParamsSchema } from "../../http/schemas/request.js"
import { parseInput } from "../../http/validation.js"

export function tableExport(request: FastifyRequest, reply: FastifyReply, service: Application["tableExports"],
    sessions: SessionService, mode: "options" | "download") {
    const { id } = parseInput(idParamsSchema, request.params, "无效的工作台。")
    const session = readSessionScope(request)
    if (!session) throw new ServiceError("unauthorized", "请重新登录。")
    const assertCurrent = () => assertSessionCurrent(request, sessions)
    return withRequestSignal(reply, async signal => {
        const actor = { session, assertCurrent, signal }
        if (mode === "options") {
            const input = parseInput(queryWorkspaceSchema, request.body, "请核对表格和当前查询。")
            return service.options(id, input, actor)
        }
        const input = parseInput(tableExportRequestSchema, request.body, "请重新选择导出字段、范围和格式。")
        logTarget(request, id, "export", input.componentId)
        const bytes = await service.download(id, input, actor)
        assertCurrent()
        reply.type(service.mediaTypes[input.format]).header("Content-Disposition", `attachment; filename="table.${input.format}"`)
        return bytes
    })
}
