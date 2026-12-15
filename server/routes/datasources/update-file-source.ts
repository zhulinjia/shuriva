import type { FastifyRequest } from "fastify"
import { updateInput } from "../../../shared/schemas/file-import.js"
import type { FileImportService } from "../../datasources/files/import-service.js"
import { idParamsSchema } from "../../http/schemas/request.js"
import { parseInput } from "../../http/validation.js"
import type { SessionService } from "../../auth/session.js"
import { withDatasourceSession } from "./session.js"

export async function updateFileSource(request: FastifyRequest, imports: FileImportService, sessions: SessionService) {
    const { id } = parseInput(idParamsSchema, request.params, "文件数据源无效。")
    const input = parseInput(updateInput, request.body, "请选择文件、目标表及添加或替换方式。")
    return withDatasourceSession(request, sessions, (assertCurrent) => imports.update(id, input, assertCurrent))
}
