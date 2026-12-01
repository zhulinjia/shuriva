import { z } from "zod"

// These are descriptions interpreted by the application, never executable code.
const identifier = z.string().min(1).max(255)
const scalar = z.union([z.string().max(4000), z.number().finite(), z.boolean(), z.null()])
const orderBySchema = z.object({ field: identifier, direction: z.enum(["asc", "desc"]) }).strict()
const offsetSchema = z.number().int().min(0).max(1_000_000)
export const WORKSPACE_QUERY_FILTER_LIMIT = 20

export const filterSchema = z
    .object({
        field: identifier,
        operator: z.enum(["eq", "ne", "gt", "gte", "lt", "lte", "contains"]),
        value: scalar,
    })
    .strict()

export const querySchema = z
    .object({
        id: identifier,
        datasourceId: z.uuid(),
        table: identifier,
        fields: z.array(identifier).min(1).max(100),
        filters: z.array(filterSchema).max(WORKSPACE_QUERY_FILTER_LIMIT).default([]),
        orderBy: orderBySchema.optional(),
        limit: z.number().int().min(1).max(200).default(50),
        offset: offsetSchema.default(0),
    })
    .strict()

const componentTitle = z.string().min(1).max(120)
const tableSchema = z
    .object({ id: identifier, type: z.literal("table"), title: componentTitle, queryId: identifier })
    .strict()
    .describe("展示绑定查询的记录列表。")
const metricSchema = z
    .object({ id: identifier, type: z.literal("metric"), title: componentTitle, queryId: identifier, field: identifier })
    .strict()
    .describe("展示查询首行的指定字段值。当前没有聚合能力。")
const detailSchema = z
    .object({ id: identifier, type: z.literal("detail"), title: componentTitle, queryId: identifier })
    .strict()
    .describe("展示绑定查询的首行记录。")
const placeholderSchema = z
    .object({ id: identifier, type: z.literal("placeholder"), title: componentTitle, description: z.string().min(1).max(400) })
    .strict()
    .describe("用户要求的功能暂未支持时，在原位置说明缺口，无数据绑定。")

const workspaceControlSchema = z
    .object({
        id: identifier,
        label: componentTitle,
        field: identifier.describe("表格绑定查询所用表中的字段。"),
        operator: z.enum(["contains", "eq", "range"]).describe("文本包含、类型化等值，或数值和日期的闭区间。"),
        valueType: z.enum(["text", "integer", "number", "boolean", "date"]).describe("应与数据源中可确认的字段类型一致。"),
    })
    .strict()

export const workspaceComponentSchema = z.discriminatedUnion("type", [tableSchema, metricSchema, detailSchema, placeholderSchema])

const interactiveComponentSchema = z.discriminatedUnion("type", [
    tableSchema
        .extend({ controls: z.array(workspaceControlSchema).max(8).optional() })
        .describe("展示列表，可按字段添加运行时筛选控件。"),
    metricSchema,
    detailSchema
        .extend({
            rowFrom: z
                .object({ componentId: identifier, keyField: identifier })
                .strict()
                .describe("从同源同表的表格打开详情。表格查询必须返回已确认的单列主键。")
                .optional(),
        })
        .describe("有表格行绑定时展示所选记录，否则展示绑定查询的首行。"),
    placeholderSchema,
])

const documentShape = {
    title: z.string().trim().min(1).max(120),
    description: z.string().max(1000).default(""),
    queries: z.array(querySchema).min(1).max(20).describe("组件使用的只读查询。每条新增查询应由至少一个数据组件引用。"),
}
const interactiveDocument = z.strictObject({
    ...documentShape,
    version: z.literal(2),
    components: z.array(interactiveComponentSchema).min(1).max(40),
})

function validateReferences(document: Pick<z.infer<typeof interactiveDocument>, "queries" | "components">, context: z.RefinementCtx) {
    const queries = new Map(document.queries.map((query) => [query.id, query]))
    const components = new Map(document.components.map((component) => [component.id, component]))
    if (queries.size !== document.queries.length) context.addIssue({ code: "custom", message: "Duplicate query IDs" })
    if (components.size !== document.components.length) context.addIssue({ code: "custom", message: "Duplicate component IDs" })

    const linkedTables = new Set<string>()
    for (const [index, component] of document.components.entries()) {
        if (component.type === "placeholder") continue
        const path = ["components", index]
        const query = queries.get(component.queryId)
        if (!query) {
            context.addIssue({ code: "custom", path: [...path, "queryId"], message: `Unknown query: ${component.queryId}` })
            continue
        }
        if (component.type === "metric" && !query.fields.includes(component.field)) {
            context.addIssue({ code: "custom", path: [...path, "field"], message: `Metric field is not in its query: ${component.field}` })
        }
        if (component.type === "table" && component.controls) {
            const controls = component.controls
            if (new Set(controls.map((control) => control.id)).size !== controls.length) {
                context.addIssue({ code: "custom", path: [...path, "controls"], message: "Duplicate control IDs" })
            }
            for (const [controlIndex, { operator, valueType }] of controls.entries()) {
                const invalidSearch = operator === "contains" && valueType !== "text"
                const invalidRange = operator === "range" && !["integer", "number", "date"].includes(valueType)
                if (invalidSearch || invalidRange) {
                    context.addIssue({
                        code: "custom",
                        path: [...path, "controls", controlIndex, "operator"],
                        message: "Operator is not supported for the control value type",
                    })
                }
            }
        }
        if (component.type === "detail" && component.rowFrom) {
            const { componentId, keyField } = component.rowFrom
            const table = components.get(componentId)
            const tableQuery = table?.type === "table" ? queries.get(table.queryId) : undefined
            if (
                !tableQuery ||
                tableQuery.datasourceId !== query.datasourceId ||
                tableQuery.table !== query.table ||
                !tableQuery.fields.includes(keyField) ||
                linkedTables.has(componentId)
            ) {
                context.addIssue({ code: "custom", path: [...path, "rowFrom"], message: "Invalid or duplicate row detail binding" })
            }
            linkedTables.add(componentId)
        }
    }
}

export const workspaceV1DocumentSchema = z
    .strictObject({ ...documentShape, version: z.literal(1), components: z.array(workspaceComponentSchema).min(1).max(40) })
    .superRefine(validateReferences)
export const workspaceV2DocumentSchema = interactiveDocument.superRefine(validateReferences)
export const workspaceDocumentSchema = z.discriminatedUnion("version", [workspaceV1DocumentSchema, workspaceV2DocumentSchema])

// Structured-output providers need an object at the wire schema root.
export const workspaceDraftOutputSchema = interactiveDocument
    .extend({ version: z.union([z.literal(1), z.literal(2)]).describe("使用运行时绑定时为 2。局部修改保留原版本，直至需要新能力。") })
    .transform((document, context) => {
        const parsed = workspaceDocumentSchema.safeParse(document)
        if (parsed.success) return parsed.data
        for (const { path, message } of parsed.error.issues) context.addIssue({ code: "custom", path, message })
        return z.NEVER
    })

const rangeBoundSchema = z.union([z.string().max(4000), z.number().finite()])
const runtimeValueSchema = z.union([
    rangeBoundSchema,
    z.boolean(),
    z.object({ from: rangeBoundSchema.optional(), to: rangeBoundSchema.optional() }).strict(),
])

export const workspaceRuntimeParamsSchema = z
    .object({
        controls: z.record(identifier, runtimeValueSchema).optional(),
        offset: offsetSchema.optional(),
        orderBy: orderBySchema.optional(),
        rowKey: rangeBoundSchema.optional(),
    })
    .strict()

export type WorkspaceDocument = z.infer<typeof workspaceDocumentSchema>
export type WorkspaceQuery = z.infer<typeof querySchema>
export type WorkspaceControl = z.infer<typeof workspaceControlSchema>
export type WorkspaceRuntimeParams = z.infer<typeof workspaceRuntimeParamsSchema>
