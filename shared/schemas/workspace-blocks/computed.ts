import { decimal } from "../../decimal.js"
import { getLookupMatchField } from "../../file-lookup.js"
import { z } from "zod"
import { identifier } from "./common.js"

const identity = {
    field: identifier.refine((name) => name.trim().length > 0, "计算列必须有唯一的字段名。"),
    label: z.string().trim().min(1).max(120),
}
const operands = { left: identifier, right: identifier }
export const maxComputedColumns = 16
export const computedColumnSchema = z.discriminatedUnion("operation", [
    z.strictObject({
        ...identity, ...operands,
        operation: z.enum(["add", "subtract", "multiply", "divide", "percent"]),
        precision: z.number().int().min(0).max(12).optional(),
    }),
    z.strictObject({ ...identity, ...operands, operation: z.literal("dateDiff") }),
    z.strictObject({ ...identity, source: identifier, operation: z.enum(["remainingDays", "elapsedDays"]) }),
    z.strictObject({
        ...identity,
        operation: z.literal("concat"),
        fields: z.array(identifier).min(2).max(8),
        separator: z.string().max(40).optional(),
    }),
    z.strictObject({
        ...identity,
        source: identifier,
        operation: z.literal("status"),
        operator: z.enum(["eq", "ne", "gt", "gte", "lt", "lte", "expired", "isEmpty"]),
        value: z.union([z.string().max(400), z.number().finite(), z.boolean()]).optional(),
        yes: z.string().trim().min(1).max(120),
        no: z.string().trim().min(1).max(120),
    }).refine(({ operator, value }) => (operator === "expired" || operator === "isEmpty") === (value === undefined),
        "请核对状态判断的条件值。")
        .refine(({ operator, value }) => !["gt", "gte", "lt", "lte"].includes(operator) || Boolean(decimal(value)),
            "进行大小比较时，请填写有效数字。"),
])
export type ComputedColumn = z.infer<typeof computedColumnSchema>

export const computedColumnsSchema = z.array(computedColumnSchema).max(maxComputedColumns)
    .refine((columns) => new Set(columns.map((column) => column.field)).size === columns.length, "计算列的字段名不能重复。")
    .describe("本表仅展示的派生列。只可引用查询输出中的原始字段，不能用于筛选、排序、主键或操作。")

export function computedInputs(column: ComputedColumn): string[] {
    if ("source" in column) return [column.source]
    if ("fields" in column) return column.fields
    return [column.left, column.right]
}

export function validateComputedReferences(computed: readonly ComputedColumn[] | undefined, fields: readonly string[], lookup = false) {
    if (!computed?.length) return true
    if (computed.length > maxComputedColumns || fields.length + computed.length > 100) return false
    const inputs = new Set(fields)
    const reserved = lookup ? getLookupMatchField(fields) : undefined
    const outputs = new Set(computed.map(({ field }) => field))
    return outputs.size === computed.length && computed.every((column) =>
        column.field !== reserved && !inputs.has(column.field) && computedInputs(column).every((field) => inputs.has(field)),
    )
}
