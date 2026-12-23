import { z } from "zod"
import type { WorkspaceQuery } from "../workspace-query.js"
import { compatibleScale, formatOptionsShape, type TableFormatOptions } from "./table-format.js"

const { currency, scale, precision, timeZone } = formatOptionsShape
export const valueFormatSchema = z.strictObject({
    format: z.enum(["plain", "number", "currency", "percent", "date", "datetime"]),
    currency, scale, precision, timeZone,
}).refine((value) => {
    const numeric = ["number", "currency", "percent"].includes(value.format)
    return compatibleScale(value) && (!value.currency || value.format === "currency") &&
        (!value.timeZone || value.format === "date" || value.format === "datetime") &&
        (numeric || (value.precision === undefined && value.scale === undefined))
}, "格式与精度、币种、单位或时区不匹配。")
export type ValueFormat = z.infer<typeof valueFormatSchema>

export function supportsColumnFormat(query: WorkspaceQuery, column: TableFormatOptions & { field: string }) {
    if (column.format === "datetimeMinute") return supportsValueFormat(query, column.field, { format: "datetime" })
    if (column.format === "maskedPhone") return fieldMeaning(query, column.field).operation === "raw"
    const format = valueFormatSchema.shape.format.safeParse(column.format)
    return !format.success || supportsValueFormat(query, column.field, { format: format.data, scale: column.scale })
}

// An output key is always resolved against its own query, never a workspace-wide field dictionary.
export function fieldMeaning(query: WorkspaceQuery, field: string) {
    const aggregate = query.aggregates?.find((item) => item.as === field)
    if (aggregate?.fn === "countRows") return { field, operation: aggregate.fn }
    if (aggregate) return { field, source: aggregate.field, operation: aggregate.fn }
    if (query.timeBucket?.as === field) return { field, source: query.timeBucket.field, operation: query.timeBucket.unit ?? "auto" }
    return { field, source: field, operation: query.groupBy?.includes(field) ? "group" : "raw" }
}

export function supportsValueFormat(query: WorkspaceQuery, field: string, value: ValueFormat, numericAxis = false) {
    if (!query.fields.includes(field)) return false
    if (value.format === "plain") return true
    const { operation } = fieldMeaning(query, field)
    const date = value.format === "date" || value.format === "datetime"
    if (numericAxis && date) return false
    if (query.timeBucket?.as === field) return date
    if (operation === "count" || operation === "countDistinct" || operation === "countRows") {
        return value.format === "number" && (!value.scale || value.scale === "unit")
    }
    return !date || (operation !== "sum" && operation !== "avg")
}
