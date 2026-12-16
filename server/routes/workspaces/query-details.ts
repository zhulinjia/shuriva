import type { FastifyReply, FastifyRequest } from "fastify"
import { TRANSFORM_HEADER, TRANSFORM_PROTOCOL } from "../../../shared/schemas/browser-transform.js"
import { queryDetailsRequestSchema } from "../../../shared/schemas/workspace-requests.js"
import type { SessionService } from "../../auth/session.js"
import { assertSessionCurrent } from "../../http/request-access.js"
import { withRequestSignal } from "../../http/request-signal.js"
import { parseInput } from "../../http/validation.js"
import type { WorkspaceService } from "../../workspaces/service.js"

export async function getQueryDetails(request: FastifyRequest, reply: FastifyReply, workspaces: WorkspaceService, sessions: SessionService) {
    const input = parseInput(queryDetailsRequestSchema, request.body, "无效的组件查询请求。")
    const transforms = request.headers[TRANSFORM_HEADER] === TRANSFORM_PROTOCOL
    const result = await withRequestSignal(reply, signal => workspaces.queryDetails(input, signal, transforms))
    assertSessionCurrent(request, sessions)
    return result
}
