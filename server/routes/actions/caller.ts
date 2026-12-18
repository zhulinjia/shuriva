import { actionProgress } from "../../http/workspace-log.js"
import type { FastifyRequest } from "fastify"
import type { SessionService } from "../../auth/session.js"
import { assertSessionCurrent, readSessionScope } from "../../http/request-access.js"
import { ServiceError } from "../../errors.js"

export function actionCaller(request: FastifyRequest, sessions: SessionService) {
    const session = readSessionScope(request)
    if (!session) throw new ServiceError("unauthorized", "请重新登录。")
    return { session, assertCurrent: () => assertSessionCurrent(request, sessions), progress: actionProgress(request) }
}
