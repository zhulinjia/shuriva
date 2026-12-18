import type { FastifyRequest } from "fastify"
import { activityQuerySchema, activitySchema } from "../../shared/schemas/instance-activity.js"
import type { Application } from "../application.js"
import { parseInput } from "../http/validation.js"

export function readActivity(request: FastifyRequest, { activity, modelPolicy, restrictedOrigins }: Application, production: boolean) {
    const { before } = parseInput(activityQuerySchema, request.query, "记录分页参数无效。")
    return activitySchema.parse({ ...activity.read(before), production, usage: modelPolicy.snapshot(), restrictedOrigins })
}
