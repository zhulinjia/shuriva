import { exceedsWorkspaceLimit, runCreate, type CreateOperations } from "../../http/create-request.js"
import type { SessionService } from "../../auth/session.js"
import { assertSessionCurrent } from "../../http/request-access.js"
import type { FastifyRequest, FastifyReply } from "fastify"
import { createWorkspaceSchema } from "../../../shared/schemas/workspace-requests.js"
import type { WorkspaceService } from "../../workspaces/service.js"
import { transformActor } from "./transform-actor.js"

export async function createWorkspace(
    request: FastifyRequest, reply: FastifyReply, workspaces: WorkspaceService, operations: CreateOperations, sessions: SessionService,
) {
    const parsed = createWorkspaceSchema.safeParse(request.body)
    if (!parsed.success) {
        return reply.code(400).send({
            error: "Invalid workspace description",
            issues: parsed.error.issues.map((issue) => issue.message),
        })
    }
    const assertCurrent = () => assertSessionCurrent(request, sessions)
    assertCurrent() // runCreate can return an existing receipt without entering the workspace transaction.
    const { document, initialDocument } = "document" in parsed.data
        ? parsed.data : { document: parsed.data, initialDocument: undefined }
    const changes = "transformChanges" in parsed.data ? parsed.data.transformChanges : undefined
    const actor = changes && transformActor(request, sessions)
    workspaces.assertCreateInput(document, initialDocument)
    if (exceedsWorkspaceLimit(document) || (initialDocument && exceedsWorkspaceLimit(initialDocument))) {
        return reply.code(413).send({ error: "单个工作台文档不能超过 1 MiB。" })
    }
    const result = await runCreate(request, operations, "workspace", parsed.data,
        (operation) => workspaces.create(document, operation, assertCurrent, initialDocument, changes, actor),
        actor && ((id, revision) => workspaces.replayTransformCreate(id, revision, actor)))
    assertCurrent()
    return reply.code(201).send(workspaces.withActionAvailability(result))
}
