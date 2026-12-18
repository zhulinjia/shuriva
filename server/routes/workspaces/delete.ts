import { deleteWorkspaceSchema } from "../../../shared/schemas/workspace-requests.js"
import type { FastifyRequest } from "fastify"
import type { SessionService } from "../../auth/session.js"
import { assertSessionCurrent } from "../../http/request-access.js"
import { idParamsSchema } from "../../http/schemas/request.js"
import { parseInput } from "../../http/validation.js"
import type { WorkspaceService } from "../../workspaces/service.js"

export async function deleteWorkspace(request: FastifyRequest, workspaces: WorkspaceService, sessions: SessionService) {
    const { id } = parseInput(idParamsSchema, request.params, "Invalid workspace")
    const { revision } = parseInput(deleteWorkspaceSchema, request.body, "删除工作台需要提供当前版本。")
    workspaces.remove(id, revision, () => assertSessionCurrent(request, sessions))
    return { ok: true }
}
