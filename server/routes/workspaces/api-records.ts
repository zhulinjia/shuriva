import { logTarget } from "../../http/workspace-log.js"
import type { FastifyReply, FastifyRequest } from "fastify"
import { apiRecordsSchema, apiRecordRequestSchema } from "../../../shared/schemas/api-action.js"
import type { SessionService } from "../../auth/session.js"
import type { Application } from "../../application.js"
import { parseInput } from "../../http/validation.js"
import { assertSessionCurrent, readSessionScope } from "../../http/request-access.js"
import { withRequestSignal } from "../../http/request-signal.js"
import { ServiceError } from "../../errors.js"

export async function readApiRecords(request: FastifyRequest, reply: FastifyReply,
    transfers: Application["apiTransfers"], sessions: SessionService) {
    const input = parseInput(apiRecordRequestSchema, request.body, "请核对工作台和来源记录。")
    logTarget(request, input.workspaceId, "api_records", input.componentId)
    const actor = readSessionScope(request)
    if (!actor) throw new ServiceError("unauthorized", "请重新登录。")
    assertSessionCurrent(request, sessions)
    const rows = await withRequestSignal(reply, signal => transfers.rows(input, actor, signal))
    assertSessionCurrent(request, sessions)
    return apiRecordsSchema.parse(rows)
}
