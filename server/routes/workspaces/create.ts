import { runCreate, type CreateOperations } from "../../http/create-request.js"
import type { FastifyRequest, FastifyReply } from "fastify"
import { workspaceDocumentSchema } from "../../../shared/schemas/workspace.js"
import type { WorkspaceService } from "../../workspaces/service.js"

export async function createWorkspace(request: FastifyRequest, reply: FastifyReply, workspaces: WorkspaceService, operations: CreateOperations) {
    const parsed = workspaceDocumentSchema.safeParse(request.body)
    if (!parsed.success) {
        return reply.code(400).send({
            error: "Invalid workspace description",
            issues: parsed.error.issues.map((issue) => issue.message),
        })
    }
    return reply.code(201).send(await runCreate(request, operations, "workspace", parsed.data, (operation) => workspaces.create(parsed.data, operation)))
}
