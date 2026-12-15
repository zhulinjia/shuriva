import { z } from "zod"
import { storedDisplayEnvelopeSchema } from "../../../shared/schemas/count-display.js"
import {
    makeInteractiveDocument, querySchema, tableColumnsSchema, validateReferences, workspaceV1DocumentSchema,
} from "../../../shared/schemas/workspace.js"
import { supportsColumnFormat } from "../../../shared/schemas/workspace-blocks/value-format.js"

// Older tables allowed scalar formats that contradict the aggregation. Repair presentation
// only for structurally valid, persisted columns. The document validator still checks every binding.
function storedColumns(query: unknown, columns: unknown) {
    if (!query || typeof query !== "object" || !("aggregates" in query || "timeBucket" in query)) return columns
    const result = querySchema.safeParse(query)
    if (!result.success) return columns
    const parsed = tableColumnsSchema.safeParse(columns)
    if (!parsed.success) return columns
    return parsed.data.map((column) => {
        if (supportsColumnFormat(result.data, column)) return column
        const { scale: _scale, currency: _currency, precision: _precision, timeZone: _zone, ...rest } = column
        return { ...rest, format: "plain" }
    })
}

// Retire display-only columns when reading a persisted v2 snapshot. New documents and AI
// proposals still use the strict schema directly. Never drop a real query output by name.
export function readTableLayout(value: unknown) {
    if (!value || typeof value !== "object" || !("version" in value) || value.version !== 2 ||
        !("components" in value) || !Array.isArray(value.components) || !("queries" in value) || !Array.isArray(value.queries)) return value
    const queries = value.queries
    const components = value.components.map((stored) => {
        // Earlier single-value descriptors repeated the target as their only input.
        // Normalize only that exact representation on read, without changing stored revisions.
        const component = !Array.isArray(stored?.transforms) ? stored : { ...stored, transforms: stored.transforms.map(
            (binding: unknown) => {
                if (!binding || typeof binding !== "object" || !("scope" in binding) || binding.scope !== "value"
                    || !("target" in binding) || !("inputs" in binding) || !Array.isArray(binding.inputs)) return binding
                const { inputs, ...rest } = binding
                return inputs.length === 1 && inputs[0]?.slot === "v1" && inputs[0].field === binding.target
                    && Object.keys(inputs[0]).length === 2 ? rest : binding
            },
        ) }
        if (component?.type !== "table") return component
        const query = queries.find((item) => item?.id === component.queryId)
        if (!Array.isArray(component.computed)) {
            return Array.isArray(component.columns) ? { ...component, columns: storedColumns(query, component.columns) } : component
        }
        const { computed, ...table } = component
        if (Array.isArray(table.columns)) {
            const fields = query?.fields
            const retired = new Set(computed.map((item: unknown) =>
                item && typeof item === "object" && "field" in item ? item.field : undefined))
            table.columns = table.columns.filter((item: unknown) => {
                if (!item || typeof item !== "object" || !("field" in item)) return true
                return !retired.has(item.field) || (Array.isArray(fields) && fields.includes(item.field))
            })
            if (!table.columns.length) delete table.columns
            else table.columns = storedColumns(query, table.columns)
        }
        return table
    })
    return { ...value, components }
}

// Historical documents can contain now-uninstalled display extensions and unused queries.
export const storedWorkspaceDocumentSchema = z.preprocess(readTableLayout, z.discriminatedUnion("version", [
    workspaceV1DocumentSchema, makeInteractiveDocument(storedDisplayEnvelopeSchema).superRefine(validateReferences),
]))
