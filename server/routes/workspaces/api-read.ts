import { transformActor } from "./transform-actor.js"
import { setWorkspaceCalendar } from "./read-page.js"
import { draftLogKey, logTarget } from "../../http/workspace-log.js"
import type { FastifyRequest, FastifyReply } from "fastify"
import { apiComponentRequestSchema, apiPageResultSchema } from "../../../shared/schemas/api-workspace.js"
import { TRANSFORM_HEADER, TRANSFORM_PROTOCOL } from "../../../shared/schemas/browser-transform.js"
import type { SessionService } from "../../auth/session.js"
import { assertSessionCurrent, readSessionScope } from "../../http/request-access.js"
import { withRequestSignal } from "../../http/request-signal.js"
import { parseInput } from "../../http/validation.js"
import type { WorkspaceService } from "../../workspaces/service.js"

export async function readApiComponent(request: FastifyRequest, reply: FastifyReply, workspaces: WorkspaceService, sessions: SessionService) {
    const input = parseInput(apiComponentRequestSchema, request.body, "请检查接口查询参数。")
    logTarget(request, input.scope.kind === "draft" ? input.scope.baseline?.id : input.scope.id, "api_read", input.componentId)
    const enabled = request.headers[TRANSFORM_HEADER] === TRANSFORM_PROTOCOL
    const result = await withRequestSignal(reply, signal => workspaces.apiRead(input, readSessionScope(request), signal,
        enabled, enabled ? transformActor(request, sessions) : undefined, () => assertSessionCurrent(request, sessions),
        input.scope.kind === "draft" ? draftLogKey(request) : undefined))
    assertSessionCurrent(request, sessions)
    setWorkspaceCalendar(reply)
    return apiPageResultSchema.parse(result)
}
