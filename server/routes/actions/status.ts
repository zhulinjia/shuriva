import type { FastifyRequest } from "fastify"
import { executionParamsSchema } from "../../../shared/schemas/action-binding.js"
import type { NoteService } from "../../actions/note-service.js"
import type { SessionService } from "../../auth/session.js"
import { parseInput } from "../../http/validation.js"
import { actionCaller } from "./caller.js"

export function statusNote(request: FastifyRequest, notes: NoteService, sessions: SessionService) {
    const { executionId } = parseInput(executionParamsSchema, request.params, "无效的执行编号。")
    return notes.status(executionId, actionCaller(request, sessions))
}
