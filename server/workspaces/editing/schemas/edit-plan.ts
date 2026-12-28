import { querySchema } from "../../../../shared/schemas/workspace-query.js"
import { actionParamsSchema } from "../../../../shared/schemas/action-binding.js"
import { workspaceWidthSchema } from "../../../../shared/schemas/workspace-blocks/layout.js"
import { columnFormatSchema, isValueFormat, valueFormatSchema } from "../../../../shared/schemas/workspace-blocks/value-format.js"
import { publicRule } from "../../../../shared/schemas/protocol-fields.js"
import { z } from "zod"
import { recordEditSchema } from "./record-edit.js"
import { chartSchema } from "../../../../shared/schemas/workspace-blocks/chart.js"
import { proposalColumnsSchema } from "../../../../shared/schemas/workspace-blocks/table.js"

const targetId = chartSchema.shape.id
const chartAspects = ["time", "series", "appearance", "analysis"] as const
export function isChartAspect(aspect: string): aspect is (typeof chartAspects)[number] {
    return chartAspects.some((key) => key === aspect)
}
const view = {
    targetId,
    chartType: chartSchema.shape.chartType,
    title: chartSchema.shape.title.optional(),
}
const position = z.enum(["before", "after", "start", "end"]).optional()
export const taskRequirementSchema = z.string().trim().min(1).max(1200)
    .describe("结合当前对话整理本步骤需要的业务要求，省略无关上下文、私有值和标识。")
const tableSettings = {
    columns: proposalColumnsSchema.optional().describe("按输出字段键合并列设置，保留未涉及的属性，不改变查询。"),
    language: z.literal("zh").optional().describe("把整张表的表头显示为中文。"),
    requirement: taskRequirementSchema.optional(),
}

const displayAction = z.strictObject({
    kind: z.literal("displayRule").describe("仅按明确要求替换整格显示文字。涉及原值、部分文字或其他作用范围时澄清。"),
    targetId,
    usePending: z.literal(true).optional().describe("只有明确要续用 pendingDisplay 指向的相同目标和已核实部分时填写"),
    field: targetId,
    operation: z.enum(["add", "replace", "remove"]),
    ruleRef: z.string().min(1).max(64).optional(),
    rulePosition: z.union([z.literal("recent"), z.int().positive()]).optional()
        .describe("替换或删除时与 ruleRef 同填，用户指代最近操作用 recent，否则按目标列从 1 起的序号。多条无法确认时澄清。"),
    conditions: z.array(z.strictObject({
        operator: z.enum(["eq", "startsWith", "endsWith", "contains", "emailDomain", "isEmpty"]),
        value: z.string().min(1).max(512).optional(),
        ignoreCase: z.boolean().optional(),
    })).min(1).max(8).optional(),
    join: z.enum(["all", "any"]).optional(),
    result: z.string().min(1).max(512).optional(),
})

const rowDetail = z.strictObject({ kind: z.literal("addRowDetail").describe("表格选中行的单条记录详情。"), targetId, title: chartSchema.shape.title.optional() })
const update = z.strictObject({
    kind: z.literal("update").describe("按目标及 aspect 指明已有组件要变动的部分，用 query 指明需重写的查询，执行时用 query.replace。共享查询须逐一指明受影响的组件。"), targetId,
    effect: z.enum(["style", "dictionary"]).optional(),
    aspect: z.enum(["query", "recordView", "form", "pageFilters", "columns", "presentation", "binding", "countFilters", "period", "controls",
        ...chartAspects]),
})
const tableRequirement = "tableColumns 需提供 columns 或 language，或同时提供两者。"
const roleFormats = "role=column 使用表格列格式，其他角色仅可用 " + valueFormatSchema.shape.format.options.join("、") + "。"
const subviewRequirement = "新建 subview 需用 fields 指定所需字段，明确需要全部授权字段时填 all。"
const labelRequirement = "自定义命名需在 requirement 中指定目标字段和命名要求。"
const singleAction = "other 表示不修改工作台，必须单独提交。clarify 和 unsupported 也须各自单独提交。"
const action = z.discriminatedUnion("kind", [
    rowDetail, update,
    displayAction,
    z.strictObject({
        kind: z.literal("tableColumns").describe("调整一张已有表的列展示。页面表用自身 ID，明细表用所属根组件 ID 并指定 part。" + tableRequirement),
        targetId, part: z.literal("subview").optional(), ...tableSettings,
    }).refine(input => !!input.columns || !!input.language, {
        path: ["columns"], message: tableRequirement, params: { publicReason: tableRequirement },
    }),
    z.strictObject({
        kind: z.literal("clarify").describe("编辑对象或动作不明确时单独提交一个问题。"), question: z.string().trim().min(1).max(320),
        incomplete: z.literal("displayRule").optional().describe("条件显示规则尚未完整，需保留已知条件或文字时标注。"),
    }),
    z.strictObject({ kind: z.literal("unsupported").describe("确定不支持的编辑，说明限制。"), reason: z.string().trim().min(1).max(320) }),
    z.strictObject({ kind: z.literal("rename").describe("更改组件标题。"), targetId, title: chartSchema.shape.title.trim().min(1) }),
    z.strictObject({ kind: z.literal("resize"), targetId, width: workspaceWidthSchema.or(z.literal("auto")) }),
    z.strictObject({ kind: z.literal("place"), targetId, position: position.unwrap(), anchorId: targetId.optional() }),
    z.strictObject({
        kind: z.literal("formatField").describe("更改一个输出的显示格式，保留原值。"), targetId,
        role: z.enum(["value", "x", "column", "series"]), field: targetId.optional(), display: columnFormatSchema.describe(roleFormats),
    }).refine(({ role, display }) => role === "column" || isValueFormat(display), {
        path: ["display", "format"], ...publicRule(roleFormats),
    }),
    z.strictObject({ kind: z.literal("columnWidth"), targetId, field: targetId, width: z.int().min(64).max(800) }),
    z.strictObject({
        kind: z.literal("labelFields").describe("仅改图表和指标卡的统计字段显示名。独立提交。"),
        scope: z.enum(["statistics", "charts", "metrics", "selected"]),
        targetIds: z.array(targetId).min(1).max(64).optional().describe("仅 scope 为 selected 时提供，列出所有选定的图表或指标卡。"),
        language: z.enum(["zh", "custom"]),
        requirement: taskRequirementSchema.optional(),
    }).refine(input => input.language !== "custom" || !!input.requirement, {
        path: ["requirement"], message: labelRequirement, params: { publicReason: labelRequirement },
    }),
    z.strictObject({ kind: z.literal("addView").describe("保留原组件并增加图形。复用原查询，明细表也可按已有字段另建同表、同筛选的分组统计。"), ...view, position }),
    z.strictObject({ kind: z.literal("changeView").describe("原地切换图形。"), ...view }),
    z.strictObject({
        kind: z.literal("add").describe("在当前工作台新增组件，包括追加统计、表格或图表。按实际输出逐项列出 outputs，含重复类型。"), count: z.int().min(1).max(32).optional(),
        outputs: z.array(z.enum(["table", "metric", "count", "detail", "chart", ...chartSchema.shape.chartType.options])).min(1).max(32),
    }),
    z.strictObject({
        kind: z.literal("subview").describe("在图表数据点或指标卡内打开专属记录明细，或继续修改其中的表格。targetId 取入口所属根组件。默认 drawer，居中为 dialog。省略未变项，fields 仅改变取数范围，columns 只改表格显示。同一明细的多项变更可以一起提交。"), targetId, mode: z.enum(["drawer", "dialog"]).optional(),
        fields: z.union([z.literal("all"), querySchema.shape.fields]).optional().describe(subviewRequirement),
        ...tableSettings,
        title: chartSchema.shape.title.optional(), remove: z.boolean().optional(),
    }),
    z.strictObject({ kind: z.literal("copy").describe("复制图表，或为独立记录组件创建可单独修改的查询和副本。"), targetId }),
    z.strictObject({ kind: z.literal("recordEdit"), targetId, edit: recordEditSchema }),
    z.strictObject({ kind: z.literal("workspace"), aspect: z.enum(["title", "description"]) }),
    z.strictObject({ kind: z.literal("rowEdit").describe("选中组件已有工具栏编辑时，单独显示或隐藏额外的行编辑按钮。"), targetId, enabled: z.boolean() }),
    z.strictObject({ kind: z.literal("removeAction").describe("仅移除现有操作入口，使用 actionBindings 同一项中的两个引用。"), targetId, actionId: actionParamsSchema.shape.actionId }),
    z.strictObject({ kind: z.literal("remove"), targetId }),
    z.strictObject({ kind: z.literal("move"), targetId }),
    z.strictObject({ kind: z.literal("layout"), targetIds: z.array(targetId).min(1).max(64).optional() }),
    z.strictObject({ kind: z.literal("other").describe(singleAction + "仅用于独立查询、咨询或业务操作。") }),
])
export const editPlanSchema = z.strictObject({
    actions: z.array(action).min(1).max(16).describe(tableRequirement + subviewRequirement + labelRequirement + singleAction),
}).superRefine(({ actions }, ctx) => {
    const index = actions.findIndex(({ kind }) => kind === "other" || kind === "unsupported" || kind === "clarify")
    if (index >= 0 && actions.length > 1) ctx.addIssue({ code: "custom", path: ["actions", index, "kind"],
        message: singleAction, params: { publicReason: singleAction } })
})
export type EditPlan = z.infer<typeof editPlanSchema>
