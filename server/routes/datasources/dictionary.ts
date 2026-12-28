import type { FastifyReply, FastifyRequest } from "fastify"
import { dictionaryRequestSchema, sourceDictionarySchema } from "../../../shared/schemas/source-dictionary.js"
import { idParamsSchema } from "../../http/schemas/request.js"
import { parseInput } from "../../http/validation.js"
import { withRequestSignal } from "../../http/request-signal.js"
import type { DatasourceService } from "../../datasources/service.js"
import type { SessionService } from "../../auth/session.js"
import { withDatasourceSession } from "./session.js"

export async function sourceDictionary(request: FastifyRequest, reply: FastifyReply, sources: DatasourceService, sessions: SessionService) {
    const { id } = parseInput(idParamsSchema, request.params, "Invalid datasource")
    const input = parseInput(dictionaryRequestSchema, request.body, "请核对字段和显示设置。")
    return withDatasourceSession(request, sessions, check => withRequestSignal(reply, async signal =>
        sourceDictionarySchema.parse(await sources.updateDictionary(id, input, signal, check))))
}
