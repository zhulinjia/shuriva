import type { FastifyRequest } from "fastify"
import { workspaceManageSchema, workspaceManagedSchema } from "../../../shared/schemas/workspace-summary.js"
import type { SessionService } from "../../auth/session.js"
import { assertSessionCurrent } from "../../http/request-access.js"
import { idParamsSchema } from "../../http/schemas/request.js"
import { parseInput } from "../../http/validation.js"
import type { WorkspaceService } from "../../workspaces/service.js"

export function manageWorkspace(request: FastifyRequest, workspaces: WorkspaceService, sessions: SessionService) {
    const { id } = parseInput(idParamsSchema, request.params, "无效的工作台。")
    const input = parseInput(workspaceManageSchema, request.body, "请检查工作台操作和当前版本。")
    workspaces.manage(id, input, () => assertSessionCurrent(request, sessions))
    return workspaceManagedSchema.parse({ ok: true })
}
