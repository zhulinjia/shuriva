import type { FastifyRequest } from "fastify"
import { DEFAULT_REQUEST_BODY_BYTES } from "../request-limits.js"
import type { WorkspaceDocument } from "../../shared/schemas/workspace.js"
import { uuidSchema } from "../../shared/schemas/identifiers.js"
import type { CreateOperation, CreateOperations } from "../create-operation.js"
import { parseInput } from "./validation.js"

export type { CreateOperations } from "../create-operation.js"

// Allow the two documents in a first edit, keeping the normal limit on each.
export const workspaceCreateBodyLimit = 2 * DEFAULT_REQUEST_BODY_BYTES + 128 * 1024

export function exceedsWorkspaceLimit(document: WorkspaceDocument) {
    return Buffer.byteLength(JSON.stringify(document)) > DEFAULT_REQUEST_BODY_BYTES
}

export async function runCreate<T>(
    request: FastifyRequest,
    operations: CreateOperations,
    kind: string,
    input: unknown,
    create: (operation?: CreateOperation) => Promise<T>,
    reload?: (id: string, revision: number) => T,
): Promise<T> {
    const key = request.headers["idempotency-key"]
    if (key === undefined) return create()
    const operation = operations.begin(kind, parseInput(uuidSchema, key, "Invalid Idempotency-Key"), input, reload)
    return operation.replay<T>() ?? await create(operation)
}
