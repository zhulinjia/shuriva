import { logTarget } from "../../http/workspace-log.js"
import type { FastifyReply, FastifyRequest } from "fastify"
import { TRANSFORM_HEADER, TRANSFORM_PROTOCOL } from "../../../shared/schemas/browser-transform.js"
import { duplicateWorkspaceSchema } from "../../../shared/schemas/workspace-duplicate.js"
import type { SessionService } from "../../auth/session.js"
import { runCreate, type CreateOperations } from "../../http/create-request.js"
import { assertSessionCurrent } from "../../http/request-access.js"
import { idParamsSchema } from "../../http/schemas/request.js"
import { parseInput } from "../../http/validation.js"
import type { WorkspaceService } from "../../workspaces/service.js"

export async function duplicateWorkspace(
    request: FastifyRequest, reply: FastifyReply, workspaces: WorkspaceService, operations: CreateOperations, sessions: SessionService,
) {
    const { id } = parseInput(idParamsSchema, request.params, "工作台编号无效。")
    const input = parseInput(duplicateWorkspaceSchema, request.body, "请检查副本名称和工作台版本。")
    const assertCurrent = () => assertSessionCurrent(request, sessions)
    const transforms = request.headers[TRANSFORM_HEADER] === TRANSFORM_PROTOCOL
    assertCurrent()
    const result = await runCreate(request, operations, "workspace", { duplicateOf: id, ...input },
        operation => workspaces.duplicate(id, input, transforms, assertCurrent, operation),
        (copyId, revision) => {
            workspaces.assertRevision(copyId, revision)
            return workspaces.requireWorkspace(copyId, transforms)
        })
    assertCurrent()
    logTarget(request, result.id)
    return reply.code(201).send(workspaces.withActionAvailability(result))
}
