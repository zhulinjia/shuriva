import { runCreate, type CreateOperations } from "../../http/create-request.js"
import type { FastifyRequest, FastifyReply } from "fastify"
import { createInput } from "../../../shared/schemas/file-import.js"
import type { FileImportService } from "../../datasources/files/import-service.js"
import { parseInput } from "../../http/validation.js"
import type { SessionService } from "../../auth/session.js"
import { withDatasourceSession } from "./session.js"

export async function createFileSource(
    request: FastifyRequest, reply: FastifyReply, imports: FileImportService, operations: CreateOperations, sessions: SessionService,
) {
    const input = parseInput(createInput, request.body, "请选择文件，填写数据源名称及有效、唯一的目标表名。")
    const result = await withDatasourceSession(request, sessions, (assertCurrent) =>
        runCreate(request, operations, "file", input, (operation) => imports.create(input, operation, assertCurrent)))
    return reply.code(201).send(result)
}
