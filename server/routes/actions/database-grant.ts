import type { FastifyRequest } from "fastify"
import { databaseTableSchema } from "../../../shared/schemas/database.js"
import type { Application } from "../../application.js"
import { parseInput } from "../../http/validation.js"
import { actionCaller } from "./caller.js"

export function grantDatabase(request: FastifyRequest, { database, sessions }: Pick<Application, "database" | "sessions">) {
    const input = parseInput(databaseTableSchema, request.body, "请核对 SQL、数据范围或确认信息。")
    return database.grant(input, actionCaller(request, sessions))
}
