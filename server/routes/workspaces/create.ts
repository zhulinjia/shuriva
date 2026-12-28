import { actionProgress, logTarget } from "../../http/workspace-log.js"
import { exceedsWorkspaceLimit, runCreate, type CreateOperations } from "../../http/create-request.js"
import type { SessionService } from "../../auth/session.js"
import type { Application } from "../../application.js"
import { assertSessionCurrent, readSessionScope } from "../../http/request-access.js"
import type { FastifyRequest, FastifyReply } from "fastify"
import { createWorkspaceSchema } from "../../../shared/schemas/workspace-requests.js"
import type { WorkspaceService } from "../../workspaces/service.js"
import { transformActor } from "./transform-actor.js"

export async function createWorkspace(
    request: FastifyRequest,
    reply: FastifyReply,
    workspaces: WorkspaceService,
    operations: CreateOperations,
    sessions: SessionService,
    memory: Application["memory"],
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
    const { document, initialDocument } = "document" in parsed.data ? parsed.data : { document: parsed.data, initialDocument: undefined }
    const changes = "transformChanges" in parsed.data ? parsed.data.transformChanges : undefined
    const actor = changes && transformActor(request, sessions)
    workspaces.assertCreateInput(document, initialDocument)
    if (exceedsWorkspaceLimit(document) || (initialDocument && exceedsWorkspaceLimit(initialDocument))) {
        return reply.code(413).send({ error: "单个工作台文档不能超过 1 MiB。" })
    }
    let created = false
    const result = await runCreate(
        request,
        operations,
        "workspace",
        parsed.data,
        async (operation) => {
            const saveTask =
                "taskReceipt" in parsed.data ? await memory.bind(parsed.data.taskReceipt, readSessionScope(request), document) : undefined
            // An operation can still replay after schema checks, inside the write transaction.
            created = !operation
            return workspaces.create(
                document,
                operation && {
                    replay: <T>() => operation.replay<T>(),
                    complete(result) {
                        const stored = operation.complete(result)
                        created = true
                        return stored
                    },
                },
                assertCurrent,
                initialDocument,
                changes,
                actor,
                saveTask,
            )
        },
        workspaces.createReplayLoader(document, actor),
    )
    assertCurrent()
    logTarget(request, result.id)
    actionProgress(request).created = created
    return reply.code(201).send(workspaces.withActionAvailability(result))
}
