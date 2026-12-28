import type { FastifyRequest } from "fastify"
import { memoryChangeSchema, workspaceMemorySchema } from "../../../shared/schemas/workspace-memory.js"
import type { Application } from "../../application.js"
import type { SessionService } from "../../auth/session.js"
import { assertSessionCurrent } from "../../http/request-access.js"
import { idParamsSchema } from "../../http/schemas/request.js"
import { parseInput } from "../../http/validation.js"

export async function workspaceMemory(request: FastifyRequest, memory: Application["memory"], sessions: SessionService) {
    const { id } = parseInput(idParamsSchema, request.params, "工作台无效。")
    const change = request.method === "POST" ? parseInput(memoryChangeSchema, request.body, "请核对制作任务和规则。") : undefined
    return workspaceMemorySchema.parse(await memory.manage(id, () => assertSessionCurrent(request, sessions), change))
}
