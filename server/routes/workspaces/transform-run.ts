import type { FastifyRequest } from "fastify"
import { transformRunRequestSchema, transformRunResponseSchema } from "../../../shared/schemas/transform-access.js"
import type { SessionService } from "../../auth/session.js"
import { parseInput } from "../../http/validation.js"
import type { TransformAccess } from "../../workspaces/service.js"
import { transformActor } from "./transform-actor.js"

export function transformRun(request: FastifyRequest, transforms: TransformAccess, sessions: SessionService) {
    const input = parseInput(transformRunRequestSchema, request.body, "组件脚本请求无效。")
    return transformRunResponseSchema.parse(transforms.run(input, transformActor(request, sessions)))
}
