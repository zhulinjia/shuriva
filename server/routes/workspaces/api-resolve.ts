import { logTarget } from "../../http/workspace-log.js"
import type { FastifyRequest } from "fastify"
import { apiResolveSchema, apiReceiptSchema } from "../../../shared/schemas/api-action.js"
import type { SessionService } from "../../auth/session.js"
import type { Application } from "../../application.js"
import { parseInput } from "../../http/validation.js"
import { assertSessionCurrent } from "../../http/request-access.js"

export async function resolveApiAction(request: FastifyRequest, actions: Application["apiActions"], sessions: SessionService) {
    const input = parseInput(apiResolveSchema, request.body, "请核对接口操作请求。")
    logTarget(request, input.workspaceId)
    assertSessionCurrent(request, sessions)
    return apiReceiptSchema.parse(await actions.resolve(input))
}
