import type { FastifyRequest } from "fastify"
import { relationMappingSchema } from "../../../shared/schemas/datasource-metadata.js"
import { idParamsSchema } from "../../http/schemas/request.js"
import { parseInput } from "../../http/validation.js"
import type { DatasourceService } from "../../datasources/service.js"
import type { SessionService } from "../../auth/session.js"
import { withDatasourceSession } from "./session.js"

export async function previewFileRelation(request: FastifyRequest, sources: DatasourceService, sessions: SessionService) {
    const { id } = parseInput(idParamsSchema, request.params, "数据源编号无效。")
    const relation = parseInput(relationMappingSchema, request.body, "请选择来源表、目标表和关联字段。")
    return withDatasourceSession(request, sessions, () => sources.previewRelation(id, relation))
}
