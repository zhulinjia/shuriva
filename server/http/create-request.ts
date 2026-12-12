import type { FastifyRequest } from "fastify"
import { uuidSchema } from "../../shared/schemas/identifiers.js"
import type { CreateOperation, CreateOperations } from "../create-operation.js"
import { parseInput } from "./validation.js"

export type { CreateOperations } from "../create-operation.js"

export async function runCreate<T>(
    request: FastifyRequest,
    operations: CreateOperations,
    kind: string,
    input: unknown,
    create: (operation?: CreateOperation) => Promise<T>,
): Promise<T> {
    const key = request.headers["idempotency-key"]
    if (key === undefined) return create()
    const operation = operations.begin(kind, parseInput(uuidSchema, key, "Invalid Idempotency-Key"), input)
    return operation.replay<T>() ?? await create(operation)
}
