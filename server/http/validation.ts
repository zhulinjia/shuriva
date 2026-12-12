import type { z } from "zod"
import { ServiceError } from "../errors.js"

export function parseInput<T extends z.ZodType>(schema: T, value: unknown, message: string): z.output<T> {
    const parsed = schema.safeParse(value)
    if (!parsed.success) throw new ServiceError("invalid_input", message)
    return parsed.data
}
