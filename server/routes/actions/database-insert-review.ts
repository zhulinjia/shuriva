import { logTarget } from "../../http/workspace-log.js"
import type { FastifyRequest } from "fastify"
import { databaseInputSchema } from "../../../shared/schemas/database.js"
import type { Application } from "../../application.js"
import { parseInput } from "../../http/validation.js"
import { actionCaller } from "./caller.js"

export function reviewInsert(request: FastifyRequest, { database, sessions }: Pick<Application, "database" | "sessions">) {
    const input = parseInput(databaseInputSchema, request.body, "请核对上次新增的记录及执行编号。")
    logTarget(request, input.workspace?.id)
    return database.reviewInsert(input, actionCaller(request, sessions))
}
