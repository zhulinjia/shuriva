import type { FastifyRequest } from "fastify"
import { workspaceSummaryListSchema } from "../../../shared/schemas/workspace-summary.js"
import { listWorkspacesSchema } from "../../../shared/schemas/workspace-requests.js"
import { parseInput } from "../../http/validation.js"
import type { WorkspaceService } from "../../workspaces/service.js"

export function listWorkspaces(request: FastifyRequest, workspaces: WorkspaceService, trash = false) {
    parseInput(listWorkspacesSchema, request.query, "工作台目录不接受查询参数。")
    return workspaceSummaryListSchema.parse(workspaces.summaries(trash))
}
