import type { FastifyRequest } from "fastify"
import { executionParamsSchema } from "../../../shared/schemas/action-binding.js"
import type { RefundService } from "../../actions/refund-service.js"
import type { SessionService } from "../../auth/session.js"
import { parseInput } from "../../http/validation.js"
import { actionCaller } from "./caller.js"
import { ServiceError } from "../../errors.js"

export function statusRefund(request: FastifyRequest, refunds: RefundService | undefined, sessions: SessionService) {
    if (!refunds) throw new ServiceError("forbidden", "当前未开放沙箱退款申请。")
    const { executionId } = parseInput(executionParamsSchema, request.params, "无效的执行编号。")
    return refunds.status(executionId, actionCaller(request, sessions))
}
