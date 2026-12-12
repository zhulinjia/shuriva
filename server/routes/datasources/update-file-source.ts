import type { FastifyRequest } from "fastify"
import { updateInput } from "../../../shared/schemas/file-import.js"
import type { FileImportService } from "../../datasources/files/import-service.js"
import { idParamsSchema } from "../../http/schemas/request.js"
import { parseInput } from "../../http/validation.js"

export async function updateFileSource(request: FastifyRequest, imports: FileImportService) {
    const { id } = parseInput(idParamsSchema, request.params, "文件数据源无效。")
    const input = parseInput(updateInput, request.body, "请选择文件、目标表及添加或替换方式。")
    return imports.update(id, input)
}
