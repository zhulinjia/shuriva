import type { FastifyRequest } from "fastify"
import { transformPauseRequestSchema, transformPauseResponseSchema } from "../../../shared/schemas/transform-access.js"
import type { SessionService } from "../../auth/session.js"
import { parseInput } from "../../http/validation.js"
import type { TransformAccess } from "../../workspaces/service.js"
import { transformActor } from "./transform-actor.js"

export function transformPause(request: FastifyRequest, transforms: TransformAccess, sessions: SessionService) {
    const input = parseInput(transformPauseRequestSchema, request.body, "组件脚本请求无效。")
    return transformPauseResponseSchema.parse(transforms.pause(input, transformActor(request, sessions)))
}
