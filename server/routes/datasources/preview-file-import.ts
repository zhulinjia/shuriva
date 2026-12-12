import type { FastifyRequest } from "fastify"
import { previewInput } from "../../../shared/schemas/file-import.js"
import type { FileImportService } from "../../datasources/files/import-service.js"
import { parseInput } from "../../http/validation.js"

export async function previewFileImport(request: FastifyRequest, imports: FileImportService) {
    const input = parseInput(previewInput, request.body, "请选择最多 8 个文件，总大小不超过 8 MiB。")
    return imports.preview(input.files)
}
