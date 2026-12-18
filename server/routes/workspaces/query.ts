import { logTarget } from "../../http/workspace-log.js"
import type { SessionService } from "../../auth/session.js"
import { readSessionScope } from "../../http/request-access.js"
import { readWorkspacePage } from "./read-page.js"
import type { FastifyReply, FastifyRequest } from "fastify"
import { queryWorkspaceSchema } from "../../../shared/schemas/workspace-requests.js"
import { TRANSFORM_HEADER, TRANSFORM_PROTOCOL } from "../../../shared/schemas/browser-transform.js"
import { idParamsSchema } from "../../http/schemas/request.js"
import { parseInput } from "../../http/validation.js"
import type { TransformAccess, WorkspaceService } from "../../workspaces/service.js"

export async function runWorkspaceQuery(request: FastifyRequest, reply: FastifyReply, workspaces: WorkspaceService, sessions: SessionService,
    transforms: TransformAccess) {
    const { id } = parseInput(idParamsSchema, request.params, "Invalid workspace")
    const { componentId, revision, params } = parseInput(queryWorkspaceSchema, request.body, "无效的工作台运行参数。")
    logTarget(request, id, request.headers["x-shuriva-page-info"] === "total" ? "total" : "rows", componentId)
    return readWorkspacePage(request, reply, sessions, (options) => workspaces.queryResult(id, revision, componentId, params, {
        ...options, sessionScope: readSessionScope(request), transformProtocol: request.headers[TRANSFORM_HEADER] === TRANSFORM_PROTOCOL,
    }), transforms, { kind: "saved", baseline: { id, revision } })
}
