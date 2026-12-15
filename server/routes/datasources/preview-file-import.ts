import type { FastifyRequest } from "fastify"
import { previewInput } from "../../../shared/schemas/file-import.js"
import type { FileImportService } from "../../datasources/files/import-service.js"
import { parseInput } from "../../http/validation.js"
import type { SessionService } from "../../auth/session.js"
import { withDatasourceSession } from "./session.js"

export async function previewFileImport(request: FastifyRequest, imports: FileImportService, sessions: SessionService) {
    const input = parseInput(previewInput, request.body, "请选择最多 8 个文件，总大小不超过 8 MiB。")
    return withDatasourceSession(request, sessions, () => imports.preview(input.files))
}
