import { z } from "zod"
import { rangeKey } from "../../../shared/calendar-days.js"
import { periodSchema, timeRangeSchema } from "../../../shared/schemas/time-range.js"
import { draftPropertySchema, draftRuleSchema, type DraftPath } from "../../../shared/schemas/assistant-trace.js"
import { workspaceProposalSchema } from "../../../shared/schemas/workspace.js"
import { workspaceOperationsSchema } from "../../workspaces/editing/schemas/operations.js"
import type { DraftRequest } from "../draft-validation.js"
import { namedPeriods, requestedPeriods } from "../period-repair.js"
import { countEditSchema } from "./model-output.js"
import { proposalSchema, queryDatasetInputSchema } from "./workspace-tool-input.js"

// Use the same leaf contracts for diagnosis, model guidance and validation.
// The caller keeps the rejected object private. Paths are always server-owned.
function unwrap(schema: z.ZodType): z.ZodType {
    if (schema instanceof z.ZodOptional || schema instanceof z.ZodDefault || schema instanceof z.ZodNullable) {
        return unwrap(schema.unwrap() as z.ZodType)
    }
    return schema
}

function property(root: z.ZodType, value: unknown, path: DraftPath) {
    let schema = root
    for (const key of path) {
        schema = unwrap(schema)
        if (!value || typeof value !== "object") return
        if (schema instanceof z.ZodDiscriminatedUnion) {
            const type = "type" in value ? value.type : undefined
            const branch = schema.options.find(option =>
                option instanceof z.ZodObject && option.shape.type instanceof z.ZodLiteral && option.shape.type.value === type)
            if (!(branch instanceof z.ZodObject)) return
            schema = branch
        }
        if (typeof key === "number") {
            if (!(schema instanceof z.ZodArray) || !Array.isArray(value) || !Object.hasOwn(value, key)) return
            schema = schema.element as z.ZodType
        } else {
            if (!(schema instanceof z.ZodObject) || !Object.hasOwn(schema.shape, key)) return
            schema = schema.shape[key]
        }
        value = Reflect.get(value, key)
    }
    return { schema: unwrap(schema), value }
}

// A correction cannot retarget an edit or rewrite a source, expression, filter,
// default, action or access constraint. Whole objects are not editable by default.
const display = new Set([
    "title", "description", "label", "width", "height", "align", "wrap", "pin", "order", "group",
    "format", "precision", "color", "bold", "icon", "palette", "legend", "grid", "labels", "smooth",
    "mark", "axis", "xTitle", "yTitle", "chartType", "fill",
])
const protectedKeys = new Set([
    "actions", "apiActions", "filters", "having", "lookup", "rules", "dictionary", "rowsFrom", "rowFrom",
    "orderBy", "controls", "pageFilters", "defaultValue", "trigger", "operation", "display", "props",
])

function editable(path: DraftPath, value: unknown, schema: z.ZodType, query: boolean) {
    if (path.some(key => typeof key === "string" && protectedKeys.has(key))) return false
    const name = path.at(-1)
    const parent = path.at(-2)
    if (query && name === "fields" && path.length === 1) return value === undefined
    if (name === "layout" || name === "appearance") return !value || typeof value !== "object" || !Object.keys(value).length
    if (!query && name === "fields" && (path[0] === "queries" || parent === "query")) {
        return value === undefined || Array.isArray(value) && !value.length
    }
    if (schema instanceof z.ZodArray || schema instanceof z.ZodObject) return false
    if (typeof name === "string" && display.has(name)) return true
    // Never turn an obsolete string preset into a valid executable range.
    if (name === "range" && parent === "period") return value === undefined
    if (parent === "range" || typeof parent === "number" && path.at(-3) === "ranges") {
        return name === "unit" || name === "count" || name === "startDay" || name === "endDay" || name === "offset"
    }
    if (value !== undefined) return false
    return name === "field" && (parent === "period" || parent === "periods" ||
        path[0] === "components" && path.length === 3)
        || name === "xField" || name === "yField"
}

function inputContract(tool: string, args: Record<string, unknown>) {
    if (tool === "query_dataset") return { schema: queryDatasetInputSchema, input: args }
    if (tool !== "propose_workspace") return
    const proposal = proposalSchema.safeParse(args).data
    if (!proposal) return
    const { mode, candidate } = proposal
    if (mode === "count" && proposal.presentation) return
    const schema = mode === "count" ? countEditSchema : mode === "operations" ? workspaceOperationsSchema : workspaceProposalSchema
    return { schema, input: candidate }
}

// Narrow a corrected choice to the business meaning already established.
// A well-typed but different interval would silently change the count.
function rangeConstraint(path: DraftPath, input: Record<string, unknown>, requested: string[]) {
    const rangeIndex = path.indexOf("range")
    const index = rangeIndex >= 0 ? rangeIndex : path.includes("ranges") ? path.indexOf("ranges") + 1 : -1
    if (index < 0) return
    let allowed = requested
    if (path[0] === "components" && typeof path[1] === "number" && Array.isArray(input.components)) {
        const card: unknown = input.components[path[1]]
        if (card && typeof card === "object" && "title" in card && typeof card.title === "string") {
            const named = namedPeriods(card.title)
            if (named.length === 1) allowed = requested.length ? named.filter(range => requested.includes(range)) : named
        }
    }
    if (!requested.length && !allowed.length) return
    let existing: unknown = input
    for (const key of path.slice(0, index + 1)) {
        if (!existing || typeof existing !== "object") return
        existing = Reflect.get(existing, key)
    }
    return { location: path.slice(0, index + 1).join("."), existing, allowed, key: path[index + 1] }
}

export function correctionFields(tool: string, args: Record<string, unknown>, request?: DraftRequest) {
    const contract = inputContract(tool, args)
    if (!contract) return
    const { schema, input } = contract
    const parsed = schema.safeParse(input)
    if (parsed.success || !parsed.error.issues.length || parsed.error.issues.length > 16) return
    const rule = draftRuleSchema.safeParse(parsed.error.issues[0]?.code).data
    if (tool === "query_dataset" && !("mode" in input) && !("fields" in input) &&
        parsed.error.issues.every(({ path }) => path.length === 1 && path[0] === "mode" ||
            path.length === 2 && path[0] === "period" && path[1] === "field" &&
            input.period && typeof input.period === "object" && !("field" in input.period))) {
        const { mode, fields } = queryDatasetInputSchema.shape
        const paths: DraftPath[] = [["mode"], ["fields"]]
        const bind = parsed.error.issues.some(({ path }) => path[0] === "period")
        if (bind) paths.push(["period", "field"])
        const selection = z.strictObject({
            fix1: mode.describe("mode · 依据需求选择列表或计数"),
            fix2: fields.describe("fields · 仅 rows 必填，选择已核实的必要展示列"),
            ...(bind && { fix3: periodSchema.shape.field.describe("period.field · 选择已核实的时间字段") }),
        }).refine(({ fix1, fix2 }) => (fix1 === "rows") === !!fix2)
        return { schema: selection, rule, paths }
    }
    // These contracts have an existing semantic preflight. A refusal there
    // cannot be retried as a structural error.
    if (tool === "query_dataset" && parsed.error.issues.every(issue => issue.path[0] === "title")) return
    if ((args.mode === "create" || args.mode === "replace") && parsed.error.issues.every(({ path }) =>
        path.at(-1) === "title" || path.at(-1) === "description" ||
        (path.at(-1) === "label" && path.includes("controls")))) return
    const slots = new Map<string, { path: DraftPath; schema: z.ZodType }>()
    const requested = requestedPeriods(request)
    for (const issue of parsed.error.issues) {
        const path: DraftPath = []
        for (const part of issue.path) {
            const key = typeof part === "number" ? part : draftPropertySchema.safeParse(part).data
            if (key === undefined || key === "*" || path.length >= 16) return
            path.push(key)
        }
        const field = property(schema, input, path)
        if (!field || !editable(path, field.value, field.schema, tool === "query_dataset")) return
        slots.set(path.join("."), { path, schema: field.schema })
    }
    const fields = [...slots.values()]
    const shape: Record<string, z.ZodType> = {}
    for (const [i, field] of fields.entries()) {
        shape["fix" + (i + 1)] = field.schema.describe([field.path.join("."), field.schema.description].filter(Boolean).join(" · "))
    }
    const ranges = fields.flatMap(({ path }, index) => {
        const constraint = rangeConstraint(path, input, requested)
        return constraint ? [{ ...constraint, slot: "fix" + (index + 1) }] : []
    })
    // Check completed ranges together. Several broken attributes in one
    // range cannot be validated independently against their original siblings.
    const corrections = z.strictObject(shape).refine(fixes => {
        const completed = new Map<string, unknown>()
        for (const { location, existing, key, slot } of ranges) {
            const current = completed.get(location) ?? existing
            completed.set(location, key && current && typeof current === "object" ? { ...current, [key]: fixes[slot] } : fixes[slot])
        }
        return ranges.every(({ location, allowed }) => {
            const range = timeRangeSchema.safeParse(completed.get(location)).data
            return !!range && allowed.includes(rangeKey(range))
        })
    })
    return { schema: corrections, rule, paths: fields.map(field => field.path) }
}
