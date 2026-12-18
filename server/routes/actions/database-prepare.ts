import { logTarget } from "../../http/workspace-log.js"
import type { FastifyRequest } from "fastify"
import { databaseInputSchema } from "../../../shared/schemas/database.js"
import type { Application } from "../../application.js"
import { parseInput } from "../../http/validation.js"
import { actionCaller } from "./caller.js"

export function prepareDatabase(request: FastifyRequest, { database, sessions }: Pick<Application, "database" | "sessions">) {
    const input = parseInput(databaseInputSchema, request.body, "请核对表单、SQL、数据范围或确认信息。")
    logTarget(request, input.workspace?.id)
    return database.prepare(input, actionCaller(request, sessions))
}
