import type { FastifyRequest } from "fastify"
import { assistantTraceSchema } from "../../../shared/schemas/assistant-trace.js"
import type { Application } from "../../application.js"
import { idParamsSchema } from "../../http/schemas/request.js"
import { parseInput } from "../../http/validation.js"

export function readTrace(request: FastifyRequest, history: Application["logs"]) {
    const { id } = parseInput(idParamsSchema, request.params, "请核对链路编号。")
    return assistantTraceSchema.parse(history.read(id, null))
}
