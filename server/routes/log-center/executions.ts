import type { FastifyRequest } from "fastify"
import { agentLogCursorSchema, agentLogDetailSchema, agentLogFilterSchema, agentLogPageSchema } from "../../../shared/schemas/agent-log.js"
import type { Application } from "../../application.js"
import { idParamsSchema } from "../../http/schemas/request.js"
import { parseInput } from "../../http/validation.js"

export function listExecutions(request: FastifyRequest, logs: Application["logs"]) {
    const filter = parseInput(agentLogFilterSchema, request.query, "请核对执行记录筛选条件。")
    return agentLogPageSchema.parse(logs.executions(filter))
}

export function readExecution(request: FastifyRequest, logs: Application["logs"]) {
    const { id } = parseInput(idParamsSchema, request.params, "请核对执行记录编号。")
    const cursor = parseInput(agentLogCursorSchema, request.query, "请核对执行记录明细位置。")
    return agentLogDetailSchema.parse(logs.execution(id, cursor))
}
