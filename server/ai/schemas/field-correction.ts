import { z } from "zod"
import { filterSchema } from "../../../shared/schemas/workspace-query.js"
import { periodSchema } from "../../../shared/schemas/time-range.js"
import { draftPropertySchema, draftRuleSchema, type DraftPath } from "../../../shared/schemas/assistant-trace.js"
import { workspaceProposalSchema } from "../../../shared/schemas/workspace.js"
import { workspaceOperationsSchema } from "../../workspaces/editing/schemas/operations.js"
import { countEditSchema } from "./model-output.js"
import { proposalSchema, queryDatasetInputSchema } from "./workspace-tool-input.js"

export type MetricChoice = { key: string; position: number } & (
    { kind: "output"; functions: string[] } | { kind: "format" }
)
export function filterCorrectionsSchema(items: { table: string; filter: { field: string; operator: string }; kind: string; operator: boolean }[]) {
    const shape: Record<string, z.ZodType<{ value: unknown; operator?: string }>> = {}
    for (const [index, item] of items.entries()) {
        const hint = item.kind === "date" || item.kind === "datetime" ? "固定筛选按日比较，只填 YYYY-MM-DD。动态范围使用时段参数，需改用时段时请重新规划。"
            : item.kind === "enum" ? "只允许枚举中合法的字符串和 eq。缺少值时先核实，不猜测。"
            : item.kind === "uuid" ? "使用完整 UUID 字符串和 eq。" : item.kind === "boolean" ? "使用布尔值 true 或 false。"
            : item.kind === "integer" ? "使用范围内的整数，超出安全整数使用精确整数字符串。" : ""
        const input = item.operator ? filterSchema.pick({ operator: true, value: true }) : filterSchema.pick({ value: true })
        shape["fix" + (index + 1)] = input.describe(`${item.table}.${item.filter.field} · ${item.kind} · ${item.filter.operator} ${hint}`)
    }
    return z.strictObject(shape)
}
export function metricChoicesSchema(choices: readonly MetricChoice[]) {
    const slots: Record<string, z.ZodType> = {}
    for (const choice of choices) {
        const target = `第${choice.position} 张新增指标卡`
        slots[choice.key] = choice.kind === "output"
            ? z.enum(choice.functions).describe(target + "的 field 未指向查询输出。选择已提交的聚合函数以绑定对应结果，其他口径请重新规划。")
            : z.enum(["plain", "number"]).describe(target + "的 valueFormat 与计数结果不兼容，请选择显示格式。")
    }
    return z.strictObject(slots)
}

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

// Constrain each editable slot by its protocol type and preserve unrelated arguments.
export function correctionFields(tool: string, args: Record<string, unknown>) {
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
    if ((args.mode === "create" || args.mode === "replace") && parsed.error.issues.every(({ path }) =>
        path.at(-1) === "title" || path.at(-1) === "description" ||
        (path.at(-1) === "label" && path.includes("controls")))) return
    const slots = new Map<string, { path: DraftPath; schema: z.ZodType }>()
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
    return { schema: z.strictObject(shape), rule, paths: fields.map(field => field.path) }
}
