import { logTarget } from "../../http/workspace-log.js"
import type { FastifyReply, FastifyRequest } from "fastify"
import { versionQueryRequestSchema } from "../../../shared/schemas/workspace-requests.js"
import { TRANSFORM_HEADER, TRANSFORM_PROTOCOL } from "../../../shared/schemas/browser-transform.js"
import { uuidSchema } from "../../../shared/schemas/identifiers.js"
import { VERSION_READ_HEADER } from "../../../shared/schemas/workspace-versions.js"
import type { SessionService } from "../../auth/session.js"
import { readWorkspacePage } from "./read-page.js"
import { idParamsSchema } from "../../http/schemas/request.js"
import { parseInput } from "../../http/validation.js"
import type { TransformAccess, WorkspaceService } from "../../workspaces/service.js"

export async function queryVersion(request: FastifyRequest, reply: FastifyReply, workspaces: WorkspaceService, sessions: SessionService,
    transforms: TransformAccess) {
    const { id } = parseInput(idParamsSchema, request.params, "Invalid workspace")
    const input = parseInput(versionQueryRequestSchema, request.body, "无效的版本预览参数。")
    logTarget(request, id, "version", input.componentId)
    const readId = parseInput(uuidSchema, request.headers[VERSION_READ_HEADER], "无效的版本查询标识。")
    return readWorkspacePage(request, reply, sessions, (options) =>
        workspaces.queryVersion(id, input, options, readId, request.headers[TRANSFORM_HEADER] === TRANSFORM_PROTOCOL),
    transforms, { kind: "version", baseline: { id, revision: input.revision }, targetRevision: input.targetRevision })
}
