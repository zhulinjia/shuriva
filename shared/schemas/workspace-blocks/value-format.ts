import { z } from "zod"
import { publicRule } from "../protocol-fields.js"
import type { WorkspaceQuery } from "../workspace-query.js"
import { compatibleScale, formatOptionsShape, type TableFormatOptions } from "./table-format.js"

const { currency, scale, precision, timeZone } = formatOptionsShape
const scalarFormats = z.enum(["plain", "number", "currency", "percent", "date", "datetime"])
const display = z.strictObject({ format: formatOptionsShape.format.unwrap(), currency, scale, precision, timeZone })
const mismatch = publicRule("格式与精度、币种、单位或时区不匹配。")

function scalarFormat(format: TableFormatOptions["format"]) {
    return format === "datetimeMinute" ? "datetime" : scalarFormats.safeParse(format).data
}

function compatibleOptions(value: z.infer<typeof display>) {
    const format = scalarFormat(value.format)
    const numeric = format === "number" || format === "currency" || format === "percent"
    return compatibleScale(value) && (!value.currency || format === "currency") &&
        (!value.timeZone || format === "date" || format === "datetime") &&
        (numeric || value.scale === undefined) && (numeric || value.format === "progress" || value.precision === undefined)
}

// A format edit replaces display options only. Rules and mappings have separate editing paths.
export const columnFormatSchema = display.refine(compatibleOptions, mismatch)
export const valueFormatSchema = display.extend({ format: scalarFormats }).refine(compatibleOptions, mismatch)
export type ValueFormat = z.infer<typeof valueFormatSchema>

export function isValueFormat(value: z.infer<typeof columnFormatSchema>): value is ValueFormat {
    return scalarFormats.safeParse(value.format).success
}

export function supportsColumnFormat(query: WorkspaceQuery, column: TableFormatOptions & { field: string }) {
    if (!query.fields.includes(column.field)) return false
    if (column.format === "maskedPhone") return fieldMeaning(query, column.field).operation === "raw"
    const format = scalarFormat(column.format)
    return !format || supportsValueFormat(query, column.field, { format, scale: column.scale })
}

// An output key is always resolved against its own query, never a workspace-wide field dictionary.
export function fieldMeaning(query: WorkspaceQuery, field: string) {
    const aggregate = query.annotations?.measures?.find((item) => item.as === field)
    if (aggregate?.fn === "countRows") return { field, operation: aggregate.fn }
    if (aggregate) return { field, source: aggregate.field, operation: aggregate.fn }
    if (query.timeAxis?.as === field) return { field, source: query.timeAxis.field, operation: query.timeAxis.unit ?? "auto" }
    return { field, source: field, operation: query.annotations?.dimensions?.includes(field) ? "group" : "raw" }
}

export function supportsValueFormat(query: WorkspaceQuery, field: string, value: ValueFormat, numericAxis = false) {
    if (!query.fields.includes(field)) return false
    if (value.format === "plain") return true
    const { operation } = fieldMeaning(query, field)
    const date = value.format === "date" || value.format === "datetime"
    if (numericAxis && date) return false
    if (query.timeAxis?.as === field) return date
    if (operation === "count" || operation === "countDistinct" || operation === "countRows") {
        return value.format === "number" && (!value.scale || value.scale === "unit")
    }
    return !date || (operation !== "sum" && operation !== "avg")
}
