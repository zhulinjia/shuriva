import type { FastifyRequest } from "fastify"
import { transformSourceRequestSchema, transformSourceResponseSchema } from "../../../shared/schemas/transform-access.js"
import type { SessionService } from "../../auth/session.js"
import { parseInput } from "../../http/validation.js"
import type { TransformAccess } from "../../workspaces/service.js"
import { transformActor } from "./transform-actor.js"

export async function transformSource(request: FastifyRequest, transforms: TransformAccess, sessions: SessionService) {
    const input = parseInput(transformSourceRequestSchema, request.body, "组件脚本请求无效。")
    return transformSourceResponseSchema.parse(await transforms.source(input, transformActor(request, sessions)))
}
