import { logTarget } from "../../http/workspace-log.js"
import type { FastifyRequest } from "fastify"
import { reconcileInsertSchema } from "../../../shared/schemas/database.js"
import type { Application } from "../../application.js"
import { parseInput } from "../../http/validation.js"
import { actionCaller } from "./caller.js"

export function reconcileInsert(request: FastifyRequest, { database, sessions }: Pick<Application, "database" | "sessions">) {
    const input = parseInput(reconcileInsertSchema, request.body, "请核对上次新增的记录及执行编号。")
    logTarget(request, input.input.workspace?.id)
    return database.reconcileInsert(input, actionCaller(request, sessions))
}
