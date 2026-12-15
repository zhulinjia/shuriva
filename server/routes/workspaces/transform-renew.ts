import type { FastifyRequest } from "fastify"
import { transformRenewRequestSchema, transformRenewResponseSchema } from "../../../shared/schemas/transform-access.js"
import type { SessionService } from "../../auth/session.js"
import { parseInput } from "../../http/validation.js"
import type { TransformAccess } from "../../workspaces/service.js"
import { transformActor } from "./transform-actor.js"

export function transformRenew(request: FastifyRequest, transforms: TransformAccess, sessions: SessionService) {
    const input = parseInput(transformRenewRequestSchema, request.body, "组件脚本请求无效。")
    return transformRenewResponseSchema.parse(transforms.renew(input, transformActor(request, sessions)))
}
