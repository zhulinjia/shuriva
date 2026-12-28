import { logTarget } from "../../http/workspace-log.js"
import type { FastifyRequest } from "fastify"
import { updateWorkspaceSchema } from "../../../shared/schemas/workspace-requests.js"
import { TRANSFORM_HEADER, TRANSFORM_PROTOCOL } from "../../../shared/schemas/browser-transform.js"
import type { SessionService } from "../../auth/session.js"
import type { Application } from "../../application.js"
import { assertSessionCurrent, readSessionScope } from "../../http/request-access.js"
import { idParamsSchema } from "../../http/schemas/request.js"
import { parseInput } from "../../http/validation.js"
import type { WorkspaceService } from "../../workspaces/service.js"
import { transformActor } from "./transform-actor.js"

export async function updateWorkspace(
    request: FastifyRequest,
    workspaces: WorkspaceService,
    sessions: SessionService,
    memory: Application["memory"],
) {
    const { id } = parseInput(idParamsSchema, request.params, "Invalid workspace description")
    const input = parseInput(updateWorkspaceSchema, request.body, "Invalid workspace description")
    logTarget(request, id, "history" in input ? input.history : "save")
    const changes = "document" in input ? input.transformChanges : undefined
    const actor = changes || ("history" in input && input.transformMode) ? transformActor(request, sessions) : undefined
    const saveTask =
        "document" in input && input.taskReceipt
            ? await memory.bind(input.taskReceipt, readSessionScope(request), input.document, { id, revision: input.revision })
            : undefined
    const saved = await workspaces.update(
        id,
        input.revision,
        "history" in input ? input : input.document,
        () => assertSessionCurrent(request, sessions),
        "displayChanges" in input ? input.displayChanges : undefined,
        request.headers[TRANSFORM_HEADER] === TRANSFORM_PROTOCOL,
        changes,
        actor,
        saveTask,
    )
    return workspaces.withActionAvailability(saved)
}
