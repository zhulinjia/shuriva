import type { FastifyRequest } from "fastify"
import { actionParamsSchema } from "../../../shared/schemas/action-binding.js"
import { noteExecuteSchema } from "../../../shared/schemas/note-action.js"
import type { NoteService } from "../../actions/note-service.js"
import type { SessionService } from "../../auth/session.js"
import { parseInput } from "../../http/validation.js"
import { actionCaller } from "./caller.js"

export function executeNote(request: FastifyRequest, notes: NoteService, sessions: SessionService) {
    const location = parseInput(actionParamsSchema, request.params, "无效的操作引用。")
    const input = parseInput(noteExecuteSchema, request.body, "请检查记录、备注内容与确认信息。")
    return notes.execute(location, input, actionCaller(request, sessions))
}
