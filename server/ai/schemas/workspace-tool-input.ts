import { pendingTransformsSchema } from "./pending-transforms.js"
import { z } from "zod"
import { taskSubmissionSchema } from "../../../shared/schemas/task-progress.js"
import { uuidSchema } from "../../../shared/schemas/identifiers.js"
import { chartSchema } from "../../../shared/schemas/workspace-blocks/chart.js"
import { subviewSchema } from "../../../shared/schemas/workspace-blocks/layout.js"
import { recordLayoutSchema, recordViewSchema } from "../../../shared/schemas/workspace-blocks/record-view.js"
import { querySchema } from "../../../shared/schemas/workspace.js"
import { identifier } from "../../../shared/schemas/workspace-query.js"

export const listDatasetsInputSchema = z
    .object({
        sourceId: uuidSchema.optional(),
        search: z.string().trim().max(120).optional().describe("表名或说明"),
        cursor: z.number().int().min(0).max(5_000).optional().describe("nextCursor"),
    })
    .strict()

export const describeDatasetInputSchema = z
    .object({
        sourceId: uuidSchema,
        tableName: z.string().min(1).max(255),
        field: identifier.optional().describe("精确字段名"),
        search: z.string().trim().min(1).max(120).optional().describe("字段名或授权说明"),
        compact: z.boolean().optional().describe("只看字段名和类型"),
        relationCursor: z.number().int().min(0).optional().describe("nextRelationCursor"),
        cursor: z.number().int().min(0).max(10_000).optional().describe("nextCursor"),
    })
    .strict()

// Provider-side input may omit parameters that the current turn uniquely binds.
// The executable schema above still requires a concrete source and table.
export function datasetParameters(schema: z.ZodObject, defaults: { sourceId?: string; tableName?: string } = {}) {
    if (!defaults.sourceId) return schema
    const { sourceId, tableName } = describeDatasetInputSchema.shape
    return z.strictObject({
        ...schema.shape, sourceId: sourceId.optional(),
        tableName: defaults.tableName ? tableName.optional() : tableName,
    })
}

const catalogScope = "查看可见组件与绑定用空对象，查查询定义只传 queryId。componentId 和 field 仅用于带 catalog 的目标目录。layoutNodeId 仅可搭配 cursor。"
export const workspaceDescriptionSchema = z.strictObject({
    layoutNodeId: identifier.optional().describe("读取当前布局子树，超长时用 cursor 续读。"),
    queryId: querySchema.shape.id.optional(),
    catalog: z.enum(["inspection", "transform"]).optional(),
    componentId: identifier.optional().describe("仅过滤 catalog 目标目录，不能单独提交。"),
    field: identifier.optional(),
    cursor: z.int().min(0).optional(),
}).refine(input => input.layoutNodeId ? !input.queryId && !input.catalog && !input.field && !input.componentId : input.catalog ? input.queryId === undefined :
    input.componentId === undefined && input.field === undefined && input.cursor === undefined, {
    path: ["catalog"], message: catalogScope, params: { publicReason: catalogScope },
})
export type WorkspaceDescription = z.infer<typeof workspaceDescriptionSchema>
export const listApiActionsInputSchema = z.strictObject({
    sourceId: uuidSchema.optional(),
    search: z.string().trim().min(1).max(120).optional(),
    cursor: z.int().nonnegative().max(10000).default(0),
})

const independent = z.literal(true).optional().describe("当前已有工作台时，另开独立结果才填 true。增改当前页面用 operations。")

export const historyLookupSchema = z.strictObject({
    offset: z.int().min(0).optional().describe("同一轮分段回查时传 nextOffset"),
    search: z.string().trim().min(1).max(160).optional(),
    cursor: z.int().min(0).optional(),
})

const shape = querySchema.shape
const parameterHelp = "只读查询的 :name 对应值。键名遵循 " + shape.parameters.unwrap().keyType.toJSONSchema().pattern + "。"
const resultOrderHelp = "结果集 ORDER BY 只用 SELECT 输出列、别名或序号，未输出的主键也不能追加排序。"
export const sqlReadInputSchema = z.strictObject({
    id: shape.id, datasourceId: shape.datasourceId, parameters: shape.parameters.describe(parameterHelp), timeAxis: shape.timeAxis,
    limit: shape.limit, inputs: shape.inputs.describe("可选。只填需要在查询前筛选的主表原始列名。筛选 SQL 输出时省略，不能填输出别名。"),
    sql: shape.sql.describe("只读 SELECT 或 WITH。文件及接口快照用 SQLite。输出列名唯一，参数用 :name。" + resultOrderHelp),
})

export const modelReadSchema = sqlReadInputSchema

export const validateSqlSchema = z.strictObject({
    sourceId: uuidSchema,
    sql: sqlReadInputSchema.shape.sql.describe("目标数据库单条原生语句。SELECT/WITH 返回唯一列名，可用 :name 绑定值。" + resultOrderHelp + "写入提案只用字面量。"),
    parameters: sqlReadInputSchema.shape.parameters.describe(parameterHelp + "写入禁止提供。"),
})
export const proposeSqlSchema = validateSqlSchema.extend({
    destination: z.enum(["query", "mutation"]).describe("独立 SELECT 用 query，待用户确认的写入提案用 mutation。"),
})

export const chartReferenceSchema = chartSchema.pick({
    type: true, id: true, queryId: true, xField: true, yField: true, time: true, series: true, splitBy: true,
    appearance: true, analysis: true, fieldLabels: true,
}).strip()

// Only edit proposals may echo the position of a saved section instead of its
// private title. The persisted view always has a concrete, validated title.
const section = recordLayoutSchema.shape.sections.unwrap().element
const savedSection = section.omit({ title: true }).extend({
    titleRef: z.int().min(1).max(20).describe("沿用同组件原分组标题，填写原分组的 titleRef。"),
})
export const editedLayoutSchema = recordLayoutSchema.extend({
    kind: z.enum(["cards", "list"]),
    sections: z.array(z.union([section, savedSection])).max(20).optional().describe(recordLayoutSchema.shape.sections.description!),
})
export const editedViewSchema = z.discriminatedUnion("kind", [
    editedLayoutSchema, ...recordViewSchema.options.filter(({ shape }) => !("sections" in shape)),
])

// Ownership comes from the enclosing chart. Private IDs, predicates and SQL
// have no public input, including on a replacement.
export const drilldownSchema = subviewSchema.pick({ mode: true, title: true }).partial().extend({
    fields: querySchema.shape.fields.describe("与图表同表的授权原始字段，不是聚合输出。"),
})

export const proposalSchema = z.strictObject({
    checkpoint: z.literal(true).optional().describe("仅暂存本轮有效版本以继续构建。最终交付时省略。"),
    taskProgress: taskSubmissionSchema.optional().describe("仅有待办或需说明缺口时填写。"),
    pendingTransforms: pendingTransformsSchema.optional(),
    independent,
    followUp: z.literal(true).optional().describe("默认直接交付。需另附解释或追问时才填 true。"),
    mode: z.enum(["create", "replace", "operations", "count"]),
    candidate: z.looseObject({}),
    presentation: z.literal("live").optional().describe("用户明确要查数或继续修改查询结果时填写 live。普通工作台草稿省略，也会自动进入实时预览。"),
})
export type Proposal = z.infer<typeof proposalSchema>
export const workspaceCheckSchema = proposalSchema.pick({ mode: true, candidate: true, independent: true })
