import type { FastifyRequest } from "fastify"
import { versionPreviewRequestSchema } from "../../../shared/schemas/workspace-requests.js"
import { TRANSFORM_HEADER, TRANSFORM_PROTOCOL } from "../../../shared/schemas/browser-transform.js"
import { VERSION_DISPLAY_HEADER, versionPreviewSchema } from "../../../shared/schemas/workspace-versions.js"
import { idParamsSchema } from "../../http/schemas/request.js"
import { parseInput } from "../../http/validation.js"
import type { WorkspaceService } from "../../workspaces/service.js"

export async function previewVersion(request: FastifyRequest, workspaces: WorkspaceService) {
    const { id } = parseInput(idParamsSchema, request.params, "Invalid workspace")
    const input = parseInput(versionPreviewRequestSchema, request.body, "无效的工作台版本。")
    return versionPreviewSchema.parse(workspaces.previewVersion(id, input,
        request.headers[VERSION_DISPLAY_HEADER] === "1", request.headers[TRANSFORM_HEADER] === TRANSFORM_PROTOCOL))
}
