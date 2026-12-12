import type { FastifyRequest } from "fastify"
import { sqlitePathSchema } from "../../../shared/schemas/datasource.js"
import type { DatasourceService } from "../../datasources/service.js"
import { idParamsSchema } from "../../http/schemas/request.js"
import { parseInput } from "../../http/validation.js"

export function rebindSqlite(request: FastifyRequest, sources: DatasourceService) {
    const { id } = parseInput(idParamsSchema, request.params, "Invalid datasource")
    const { path } = parseInput(sqlitePathSchema, request.body, "请填写 SQLite 数据库的绝对路径。")
    return sources.rebindSqlite(id, path)
}
