import type { FastifyRequest } from "fastify"
import { executionParamsSchema } from "../../../shared/schemas/action-binding.js"
import type { Application } from "../../application.js"
import { parseInput } from "../../http/validation.js"
import { actionCaller } from "./caller.js"

export function statusDatabase(request: FastifyRequest, { database, sessions }: Pick<Application, "database" | "sessions">) {
    const input = parseInput(executionParamsSchema, request.body, "请核对 SQL、数据范围或确认信息。")
    return database.status(input.executionId, actionCaller(request, sessions))
}
