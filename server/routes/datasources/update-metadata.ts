import type { FastifyRequest } from "fastify"
import { metadataUpdateSchema } from "../../../shared/schemas/datasource-metadata.js"
import { ServiceError } from "../../errors.js"
import { idParamsSchema } from "../../http/schemas/request.js"
import { parseInput } from "../../http/validation.js"
import type { DatasourceService } from "../../datasources/service.js"
import type { SessionService } from "../../auth/session.js"
import { withDatasourceSession } from "./session.js"

export async function updateDatasourceMetadata(request: FastifyRequest, sources: DatasourceService, sessions: SessionService) {
    const { id } = parseInput(idParamsSchema, request.params, "Invalid datasource")
    const { expectedFileRevision, ...preferences } = parseInput(metadataUpdateSchema, request.body, "数据源说明格式不正确。")
    return withDatasourceSession(request, sessions, assertCurrent => sources.updateMetadata(id, preferences, assertCurrent, schema => {
        if (schema.fileRevision !== expectedFileRevision) {
            throw new ServiceError("conflict", "文件数据源已更新，请刷新结构后重试。", "file_revision_conflict")
        }
    }))
}
