import type { FastifyRequest, FastifyReply } from "fastify"
import { downloadSchema } from "../../../shared/schemas/workflow.js"
import type { PageExport } from "../../actions/page-export.js"
import type { SessionService } from "../../auth/session.js"
import { parseInput } from "../../http/validation.js"
import { actionCaller } from "./caller.js"
import { ServiceError } from "../../errors.js"

export async function downloadPage(request: FastifyRequest, reply: FastifyReply, pages: PageExport | undefined, sessions: SessionService) {
    if (!pages) throw new ServiceError("forbidden", "当前未开放导出。")
    const { token } = parseInput(downloadSchema, request.body, "无效的下载凭证。")
    const caller = actionCaller(request, sessions)
    const csv = await pages.download(token, caller)
    caller.assertCurrent()
    return reply.type("text/csv; charset=utf-8").header("Content-Disposition", 'attachment; filename="shuriva-page.csv"')
        .header("X-Content-Type-Options", "nosniff").send(csv)
}
