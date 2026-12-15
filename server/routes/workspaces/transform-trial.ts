import type { FastifyRequest } from "fastify"
import { transformTrialRequestSchema, transformTrialResponseSchema } from "../../../shared/schemas/transform-access.js"
import type { SessionService } from "../../auth/session.js"
import { parseInput } from "../../http/validation.js"
import type { TransformAccess } from "../../workspaces/service.js"
import { transformActor } from "./transform-actor.js"

export function transformTrial(request: FastifyRequest, transforms: TransformAccess, sessions: SessionService) {
    const input = parseInput(transformTrialRequestSchema, request.body, "组件脚本请求无效。")
    return transformTrialResponseSchema.parse(transforms.trial(input, transformActor(request, sessions)))
}
