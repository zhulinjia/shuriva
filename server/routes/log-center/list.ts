import { idParamsSchema } from "../../http/schemas/request.js"
import type { FastifyRequest } from "fastify"
import { logFilterSchema, logPageSchema } from "../../../shared/schemas/log-center.js"
import type { Application } from "../../application.js"
import { parseInput } from "../../http/validation.js"

export function listLogs(request: FastifyRequest, { logs, workspaces }: Pick<Application, "logs" | "workspaces">) {
    const filter = parseInput(logFilterSchema, request.query, "请核对日志筛选条件。")
    const { id } = parseInput(idParamsSchema, request.params, "无效的工作台。")
    return logPageSchema.parse(logs.list(id, filter, () => workspaces.requireWorkspace(id).document))
}
