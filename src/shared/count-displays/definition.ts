import { z } from "zod"

export type CountDisplayConfig = { type: string; props: Record<string, unknown> }

/** A trusted display consumes a count. Only its type and validated props go into the workspace. */
export function defineCountDisplay<const Id extends string, Props extends z.ZodObject>(
    type: Id,
    description: string,
    propsSchema: Props,
) {
    if (!type || type.length > 255 || type !== type.trim()) throw new Error("计数展示类型需要 1 到 255 个字符，且不能包含首尾空格。")
    const schema = z.strictObject({ type: z.literal(type), props: propsSchema }).describe(description)
    return { type, description, propsSchema, schema }
}
