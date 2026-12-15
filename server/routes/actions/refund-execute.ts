import type { FastifyRequest } from "fastify"
import { actionParamsSchema } from "../../../shared/schemas/action-binding.js"
import { refundConfirmSchema } from "../../../shared/schemas/workflow.js"
import type { RefundService } from "../../actions/refund-service.js"
import type { SessionService } from "../../auth/session.js"
import { parseInput } from "../../http/validation.js"
import { actionCaller } from "./caller.js"
import { ServiceError } from "../../errors.js"

export function executeRefund(request: FastifyRequest, refunds: RefundService | undefined, sessions: SessionService) {
    if (!refunds) throw new ServiceError("forbidden", "当前未开放沙箱退款申请。")
    const location = parseInput(actionParamsSchema, request.params, "无效的操作引用。")
    const input = parseInput(refundConfirmSchema, request.body, "请检查申请记录和确认信息。")
    return refunds.execute(location, input, actionCaller(request, sessions))
}
