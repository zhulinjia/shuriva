import type { FastifyRequest } from "fastify"
import { versionPreviewRequestSchema } from "../../../shared/schemas/workspace-requests.js"
import { idParamsSchema } from "../../http/schemas/request.js"
import { parseInput } from "../../http/validation.js"
import type { WorkspaceService } from "../../workspaces/service.js"

export async function previewVersion(request: FastifyRequest, workspaces: WorkspaceService) {
    const { id } = parseInput(idParamsSchema, request.params, "Invalid workspace")
    const input = parseInput(versionPreviewRequestSchema, request.body, "无效的工作台版本。")
    return workspaces.previewVersion(id, input)
}
