import { logTarget } from "../../http/workspace-log.js"
import type { FastifyRequest } from "fastify"
import { apiCancelSchema } from "../../../shared/schemas/api-action.js"
import type { SessionService } from "../../auth/session.js"
import type { Application } from "../../application.js"
import { parseInput } from "../../http/validation.js"
import { assertSessionCurrent, readSessionScope } from "../../http/request-access.js"
import { ServiceError } from "../../errors.js"

export async function cancelApiAction(request: FastifyRequest, actions: Application["apiActions"], sessions: SessionService) {
    const input = parseInput(apiCancelSchema, request.body, "请核对接口操作请求。")
    assertSessionCurrent(request, sessions)
    const actor = readSessionScope(request)
    if (!actor) throw new ServiceError("unauthorized", "请重新登录。")
    logTarget(request, actions.cancel(input, actor))
    return { ok: true }
}
