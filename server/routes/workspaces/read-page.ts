import { TIME_ZONE_HEADER } from "../../../shared/schemas/time-range.js"
import type { FastifyReply, FastifyRequest } from "fastify"
import { workspaceQueryTotalSchema, type WorkspaceQueryRow } from "../../../shared/schemas/workspace-results.js"
import type { SessionService } from "../../auth/session.js"
import { ServiceError } from "../../errors.js"
import { assertSessionCurrent } from "../../http/request-access.js"
import { withRequestSignal } from "../../http/request-signal.js"
import { TRANSFORM_READ_HEADER } from "../../../shared/schemas/transform-access.js"
import type { TransformAccess, TransformProjection, TransformReadScope } from "../../workspaces/service.js"
import { transformActor } from "./transform-actor.js"

type ReadPage = (options: { signal: AbortSignal; pageInfo: boolean; tableTotal: boolean; capture?: (value: TransformProjection) => void }) =>
    Promise<{ rows: WorkspaceQueryRow[]; hasMore?: boolean }>

export function setWorkspaceCalendar(reply: FastifyReply) {
    reply.header(TIME_ZONE_HEADER, Intl.DateTimeFormat().resolvedOptions().timeZone)
    reply.header("Date", new Date().toUTCString())
}

export async function readWorkspacePage(request: FastifyRequest, reply: FastifyReply, sessions: SessionService, read: ReadPage,
    transforms: TransformAccess, scope?: TransformReadScope) {
    const mode = request.headers["x-shuriva-page-info"]
    const tableTotal = mode === "total"
    const reader = !tableTotal && scope && request.headers[TRANSFORM_READ_HEADER] === "1"
        ? transforms.reader(scope, transformActor(request, sessions)) : undefined
    const result = await withRequestSignal(reply, (signal) => read({ signal, pageInfo: mode === "1", tableTotal, capture: reader?.capture }))
    assertSessionCurrent(request, sessions)
    setWorkspaceCalendar(reply)
    if (!tableTotal) {
        const authorization = reader?.issue(result.rows)
        return authorization ? { ...result, ...authorization } : result
    }

    // COUNT(*) can be returned as decimal text by a driver. Never round an unsafe page count.
    const count = result.rows.length === 1 ? result.rows[0]?.count : undefined
    const total = typeof count === "string" && /^\d+$/.test(count) ? Number(count) : count
    const parsed = workspaceQueryTotalSchema.safeParse({ total })
    if (!parsed.success) throw new ServiceError("unavailable", "无法获取准确的总条数。")
    return parsed.data
}
