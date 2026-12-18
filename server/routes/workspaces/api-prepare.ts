import { logTarget } from "../../http/workspace-log.js"
import type { FastifyReply, FastifyRequest } from "fastify"
import { withRequestSignal } from "../../http/request-signal.js"
import { apiPrepareSchema, apiReviewSchema } from "../../../shared/schemas/api-action.js"
import type { SessionService } from "../../auth/session.js"
import type { Application } from "../../application.js"
import { parseInput } from "../../http/validation.js"
import { assertSessionCurrent, readSessionScope } from "../../http/request-access.js"
import { ServiceError } from "../../errors.js"

export async function prepareApiAction(request: FastifyRequest, reply: FastifyReply, actions: Application["apiActions"],
    transfers: Application["apiTransfers"], sessions: SessionService) {
    const input = parseInput(apiPrepareSchema, request.body, "请核对接口操作请求。")
    logTarget(request, input.workspaceId)
    assertSessionCurrent(request, sessions)
    const actor = readSessionScope(request)
    if (!actor) throw new ServiceError("unauthorized", "请重新登录。")
    const snapshot = input.transfer && await withRequestSignal(reply, signal => transfers.resolve(input, actor, signal))
    assertSessionCurrent(request, sessions)
    return apiReviewSchema.parse(actions.prepare(input, actor, snapshot))
}
