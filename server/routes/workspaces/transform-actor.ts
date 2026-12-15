import type { FastifyRequest } from "fastify"
import { TRANSFORM_HEADER, TRANSFORM_PROTOCOL } from "../../../shared/schemas/browser-transform.js"
import type { SessionService } from "../../auth/session.js"
import { ServiceError } from "../../errors.js"
import { assertSessionCurrent, readSessionScope } from "../../http/request-access.js"

export function transformActor(request: FastifyRequest, sessions: SessionService) {
    const session = readSessionScope(request)
    if (!session) throw new ServiceError("unauthorized", "请重新登录。")
    if (request.headers[TRANSFORM_HEADER] !== TRANSFORM_PROTOCOL) {
        throw new ServiceError("conflict", "请刷新页面后使用组件脚本。", "workspace_transform_protocol")
    }
    return { session, assertCurrent: () => assertSessionCurrent(request, sessions) }
}
