import type { FastifyRequest } from "fastify"
import { displayFormulaInputSchema, displayFormulaResultSchema } from "../../../shared/schemas/display-formula.js"
import { parseInput } from "../../http/validation.js"
import { assertSessionCurrent } from "../../http/request-access.js"
import type { SessionService } from "../../auth/session.js"
import type { WorkspaceService } from "../../workspaces/service.js"

export async function checkDisplayFormula(request: FastifyRequest, workspaces: WorkspaceService, sessions: SessionService) {
    const { source } = parseInput(displayFormulaInputSchema, request.body, "请填写有效的显示公式，长度不超过 2048 字节。")
    const result = await workspaces.checkDisplayFormula(source)
    assertSessionCurrent(request, sessions)
    return displayFormulaResultSchema.parse(result)
}
