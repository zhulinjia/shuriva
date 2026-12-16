import type { FastifyRequest } from "fastify"
import { grantInputSchema } from "../../../shared/schemas/database.js"
import type { Application } from "../../application.js"
import { parseInput } from "../../http/validation.js"
import { actionCaller } from "./caller.js"

export function authorizeDatabase(request: FastifyRequest, { database, sessions }: Pick<Application, "database" | "sessions">) {
    const input = parseInput(grantInputSchema, request.body, "请核对 SQL、数据范围或确认信息。")
    return database.authorize(input, actionCaller(request, sessions))
}
