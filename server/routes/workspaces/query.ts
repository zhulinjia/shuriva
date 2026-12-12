import { withRequestSignal } from "../../http/request-signal.js"
import type { FastifyReply, FastifyRequest } from "fastify"
import { queryWorkspaceSchema } from "../../../shared/schemas/workspace-requests.js"
import { idParamsSchema } from "../../http/schemas/request.js"
import { parseInput } from "../../http/validation.js"
import type { WorkspaceService } from "../../workspaces/service.js"

export async function runWorkspaceQuery(request: FastifyRequest, reply: FastifyReply, workspaces: WorkspaceService) {
    const { id } = parseInput(idParamsSchema, request.params, "Invalid workspace")
    const { componentId, revision, params } = parseInput(queryWorkspaceSchema, request.body, "无效的工作台运行参数。")
    return withRequestSignal(reply, (signal) => workspaces.queryResult(id, revision, componentId, params, {
        signal, pageInfo: request.headers["x-shuriva-page-info"] === "1",
    }))
}
