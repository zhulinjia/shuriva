import type { FastifyRequest } from "fastify"
import { apiHistorySchema } from "../../../shared/schemas/api-action.js"
import type { SessionService } from "../../auth/session.js"
import type { Application } from "../../application.js"
import { parseInput } from "../../http/validation.js"
import { idParamsSchema } from "../../http/schemas/request.js"
import { assertSessionCurrent } from "../../http/request-access.js"

export async function historyApiAction(request: FastifyRequest, actions: Application["apiActions"], sessions: SessionService) {
    const input = parseInput(idParamsSchema, request.params, "请核对接口操作请求。")
    assertSessionCurrent(request, sessions)
    return apiHistorySchema.parse(actions.history(input.id))
}
