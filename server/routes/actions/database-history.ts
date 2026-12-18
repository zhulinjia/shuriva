import type { FastifyRequest } from "fastify"
import { databaseHistoryQuerySchema, databaseHistorySchema } from "../../../shared/schemas/database-history.js"
import type { Application } from "../../application.js"
import { idParamsSchema } from "../../http/schemas/request.js"
import { parseInput } from "../../http/validation.js"
import { actionCaller } from "./caller.js"

export function historyDatabase(request: FastifyRequest, { database, sessions }: Pick<Application, "database" | "sessions">) {
    const { id } = parseInput(idParamsSchema, request.params, "请核对工作台。")
    parseInput(databaseHistoryQuerySchema, request.query, "操作记录不接受额外参数。")
    return databaseHistorySchema.parse(database.history(id, actionCaller(request, sessions)))
}
