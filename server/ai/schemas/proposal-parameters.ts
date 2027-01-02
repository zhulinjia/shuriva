import { z } from "zod"
import { workspaceLimits } from "../../../shared/workspace-limits.js"
import { workspaceProposalSchema } from "../../../shared/schemas/workspace.js"
import { periodSchema, timeRangeSchema } from "../../../shared/schemas/time-range.js"
import { chartTimeSchema } from "../../../shared/schemas/workspace-blocks/chart.js"
import { layoutComponentSchema } from "../../../shared/schemas/workspace-blocks/layout.js"
import { recordViewSchema } from "../../../shared/schemas/workspace-blocks/record-view.js"
import { MAX_EDIT_OPERATIONS, MAX_REPLAY_OPERATIONS, workspaceOperationsSchema } from "../../workspaces/editing/schemas/operations.js"
import type { ToolStep } from "../tools/types.js"
import { deliveryOptions } from "./workspace-request.js"
import { labelColumns, ownedOperations, protectedChanges } from "./owned-operations.js"
import { countEditSchema } from "./model-output.js"
import { interactiveDetail } from "../../../shared/schemas/workspace-blocks/detail.js"
import { modelChartSeries, modelChartSeriesPatch } from "./chart-intent.js"
import { proposalControlSchema, proposalPageFilterSchema } from "./control-intent.js"
import { editedViewSchema, modelReadSchema, drilldownSchema, proposalSchema, sqlReadInputSchema } from "./workspace-tool-input.js"
import { outline, requiredOutline, variants } from "./tool-outline.js"
import { concise, embeddedFields, requestedFields } from "./proposal-outline.js"

// The model submits controls and native queries. The binding phase constructs
// stored controls, derived SQL outputs, mapping snapshots and API revisions.
function byType<T extends z.ZodObject>(entries: readonly T[]) {
    const [first, ...others] = entries
    if (!first) throw new Error("Missing model input variants")
    return z.discriminatedUnion("type", [first, ...others])
}

const controls = z.array(proposalControlSchema).max(8).optional()
const pageFilters = z.array(proposalPageFilterSchema).min(1).max(8).optional().describe("共享时仅一处声明 {id,field,label,operator,defaultValue?}，其他接收组件用 {ref,field} 引用该 id。")
const rowFrom = interactiveDetail.shape.rowFrom.unwrap().partial({ keyField: true }).optional()
    .describe("按 componentId 绑定父表。仅在两查询投影同源同表的授权单列主键时可省略 keyField。")
// An existing projected value has no executable meaning by itself. The binding
// phase resolves it on its original owner or an explicitly planned view only.
const retainedRange = z.union([timeRangeSchema, z.strictObject({ type: z.literal("fixed") })])
const retainedPeriod = periodSchema.extend({ range: retainedRange }).optional()
const retainedTime = chartTimeSchema.extend({ range: retainedRange.optional() }).optional()
const [retainedAlert] = recordViewSchema.options.flatMap(({ shape }) => "threshold" in shape
    ? [z.strictObject({ kind: shape.kind, valueField: shape.valueField, operator: shape.operator })] : [])
if (!retainedAlert) throw new Error("Missing alert input contract")
const retainedView = z.union([editedViewSchema, retainedAlert]).optional()
function componentInput(entry: z.ZodObject<{ type: z.ZodLiteral<string> } & z.ZodRawShape>, retain = false) {
    const { subview: _private, ...shape } = entry.shape
    return z.strictObject({
        ...shape,
        ...("pageFilters" in shape && { pageFilters }),
        ...("controls" in shape && { controls }),
        ...("series" in shape && { series: modelChartSeries }),
        ...(["chart", "count", "metric"].includes(entry.shape.type.value) && { drilldown: drilldownSchema.optional() }),
        ...("rowFrom" in shape && { rowFrom }),
        ...(retain && "period" in shape && { period: retainedPeriod }),
        ...(retain && "time" in shape && { time: retainedTime }),
        ...(retain && "recordView" in shape && { recordView: retainedView }),
    })
}

const components = workspaceProposalSchema.shape.components.element.options
const componentTypes = components.map(item => item.shape.type.value)
export const componentContracts = components.map(item => componentInput(item))
const retainedComponents = byType(components.map(item => componentInput(item, true)))
const operationEntries = workspaceOperationsSchema.shape.operations.element.options
const nonEmpty = "请提供需要修改的属性。"
function changesSchema(fields: z.ZodRawShape) {
    return z.strictObject(fields).refine(changes => Object.values(changes).some(value => value !== undefined),
        { message: nonEmpty, params: { publicReason: nonEmpty } })
}
function operationInput(entry: typeof operationEntries[number]) {
    const { shape } = entry
    if ("query" in shape) return z.strictObject({ ...shape, query: modelReadSchema })
    if ("component" in shape) return z.strictObject({ ...shape, deriveFrom: textId().optional(),
        component: byType(shape.component.options.map(item => componentInput(item, item.shape.type.value === "chart"))) })
    if ("changes" in shape && "componentId" in shape) {
        const { columns, ...settings } = shape.changes.shape
        return z.strictObject({ ...shape, changes: changesSchema({
            ...settings,
            series: modelChartSeriesPatch,
            recordView: editedViewSchema.nullish(),
            controls: controls.nullable().describe(settings.controls.description!),
            pageFilters: pageFilters.nullable(),
            columns,
        }) })
    }
    return entry
}
export const operationContracts = operationEntries.map(item => operationInput(item))
// Shape the same properties for both the visible outline and on-demand catalog.
export const publicOperationContracts = [...operationContracts.map(entry => {
    if ("component" in entry.shape) return z.strictObject({ ...entry.shape, deriveFrom: textId().optional() })
    if ("changes" in entry.shape && "componentId" in entry.shape)
        return z.strictObject({ ...entry.shape, changes: changesSchema({ ...entry.shape.changes.shape, drilldown: protectedChanges.drilldown, rowDetail: protectedChanges.rowDetail }) })
    return entry
}), ...ownedOperations]
function textId() { return z.string().min(1).describe("仅派生图表时引用可见原表或图表的 id。") }

function localLayoutPatch(shape: Extract<typeof operationEntries[number]["shape"], { nodeId: unknown; changes: unknown }>) {
    const { weight, basis, height } = shape.changes.shape
    return z.strictObject({ ...shape, changes: changesSchema({ weight, basis, height }) })
}

type Entry = typeof operationContracts[number] | ReturnType<typeof localLayoutPatch>
const batch = (operation: z.ZodType, placement = true, staged = false) => z.strictObject({
    ...(placement && { placement: workspaceOperationsSchema.shape.placement }),
    operations: z.array(operation).min(1).max(staged ? MAX_REPLAY_OPERATIONS : MAX_EDIT_OPERATIONS),
})

export const modelOperations = batch(byType(operationContracts))
const increment = operationContracts.filter(({ shape }) =>
    shape.type.value === "component.add" || shape.type.value === "query.add" || "nodeId" in shape)
const local = operationContracts.flatMap<Entry>(entry => {
    const { shape } = entry
    if ("changes" in shape && "componentId" in shape) {
        const { title, columns } = shape.changes.shape
        return [z.strictObject({ ...shape, changes: changesSchema({ title, columns }) })]
    }
    return []
})
const scoped = operationContracts.flatMap<Entry>(entry => {
    const { shape } = entry
    if ("changes" in shape) {
        if ("nodeId" in shape) return [localLayoutPatch(shape)]
        const { form: _form, pageFilters: _page, ...editable } = shape.changes.shape
        return [z.strictObject({ ...shape, changes: changesSchema(editable) })]
    }
    return shape.type.value === "query.replace" ? [entry] : []
})

const { followUp, presentation, checkpoint, taskProgress, pendingTransforms } = proposalSchema.shape
const common = { followUp, presentation, checkpoint, taskProgress, pendingTransforms }
const { status } = taskProgress.unwrap().shape.items.element.shape
const progressOutline = z.strictObject({
    items: z.array(z.looseObject({ id: z.string(), status, dependsOn: z.array(z.string()).optional() })),
}).optional().describe("可附 requirement、reason、suggestion。")
function operations(candidate: z.ZodType) {
    return z.strictObject({ ...common, mode: z.literal("operations"), candidate })
}
const count = z.strictObject({ followUp, taskProgress, mode: z.literal("count"), candidate: countEditSchema })
const reference = z.strictObject({ id: sqlReadInputSchema.shape.id })
const apiActions = workspaceProposalSchema.shape.apiActions.describe("仅用已发现的 id、datasourceId、operationId。仅有操作时 queries 和 components 填空数组。")
const modelComponents = byType(componentContracts)
const { shared: commonLists, common: repeated } = embeddedFields(componentContracts)
// Local controls and page references differ, but both must be available to
// creation and edits without first requesting a detailed contract.
const shared: Record<string, z.ZodType> = {
    ...commonLists, controls: controls.meta({ ...concise(controls) }), pageFilters: pageFilters.meta({ ...concise(pageFilters) }),
}
const actionOutline = z.array(z.looseObject({})).max(workspaceLimits.actions).optional().describe("仅已核实的操作引用。")
// Avoid expanding the recursive tree in every provider request. The full validator
// remains on the proposal, and list_workspace_capabilities exposes the layout contract.
const layoutOutline = z.looseObject({}).optional().describe("容器可嵌套。组件叶仅 " + outline(layoutComponentSchema, true) + "。详查 layout。")

export function proposalDocument(read: z.ZodType, create: boolean, api: boolean, short?: z.ZodType) {
    return workspaceProposalSchema.omit({ apiActions: true }).extend({
        queries: z.array(create ? read : z.union([read, reference])).max(workspaceLimits.queries),
        components: z.array(short ?? (create ? modelComponents : retainedComponents)).max(workspaceLimits.components),
        ...(short && { actions: actionOutline, layout: layoutOutline }),
        ...(short && create && { title: workspaceProposalSchema.shape.title.optional() }),
        ...(api && { apiActions }),
    })
}

const independent = z.literal(true).describe("已有工作台时仅独立 create 填 true。")
const mode = {
    create: z.literal("create"),
    replace: z.literal("replace"),
}
function creation(candidate: z.ZodType, existing: boolean) {
    return z.strictObject({ ...common, mode: mode.create, candidate,
        independent: existing ? independent : independent.optional() })
}

// Before the first table read, advertise every component type without
// repeating the full controls and layout contracts. This is never a validator.
// Keep the SQL contract visible when discovery gives way to component detail.
// Edits can refer to an existing query by id alone, creations cannot.
const newRead = sqlReadInputSchema.partial({ id: true, datasourceId: true })
const creationRead = z.looseObject({ id: newRead.shape.id, datasourceId: newRead.shape.datasourceId, sql: newRead.shape.sql })
const text = z.string()
const simpleFields = { id: text.optional(), title: text.optional(), queryId: text.optional() }
const creationComponents = componentContracts.map(item => item.shape.type.value === "placeholder"
    ? item : z.strictObject({ ...item.shape, ...simpleFields }))
const optionalRead = z.looseObject({ id: text.optional(), datasourceId: text.optional(), sql: text })
const editRead = z.looseObject({ id: text, datasourceId: text, sql: text }).describe(outline(sqlReadInputSchema, true))
export const componentKeys = creationComponents.map(requiredOutline).join("\n")
export const bindingGuide = "单一已选来源可省 datasourceId。简单只读新建可省标题及未被引用的组件 id；仅一条查询可省 queryId，无引用还可省查询 id。多查询、布局引用、联动和写入请显式标识。count 数结果行（分组后为组数），单行 COUNT(*) 值用 metric 取首行 field。chart 绑定 chartType、xField、yField。表格自动列，控件用 controls 或 pageFilters=[{field,operator}]。"
function replacement(candidate: z.ZodType) {
    return z.strictObject({ ...common, mode: mode.replace, candidate })
}

function editContract(step: ToolStep, staged = false) {
    if (step.componentOnly) return { entries: scoped, schema: batch(byType(scoped), false, staged) }
    if (step.target !== "insert") return { entries: operationContracts, schema: staged ? batch(byType(operationContracts), true, true) : modelOperations }
    const additions = batch(byType(increment), true, staged)
    if (!step.partialEdit) return { entries: increment, schema: additions }
    return { entries: [...increment, ...local], schema: z.union([additions, batch(byType(local), false, staged)]) }
}

// Never published as a tool declaration. Preserve the active component and
// insertion restrictions while validating the cumulative server-side batch.
export function replayContract(step: ToolStep) {
    return operations(editContract(step, true).schema)
}

// Native tools require an object root. Preserve the discriminant on the wire
// and tie it to the corresponding candidate, including independent creation.
function editOutline(step: ToolStep, entries: Entry[]) {
    const components = requestedFields(step, componentContracts, "component", shared)
    const nested: Record<string, z.ZodType> = {}
    for (const { shape } of entries) {
        if ("query" in shape) nested.query = editRead.optional()
        if ("component" in shape) {
            const fields = Object.fromEntries(Object.entries(components).filter(([name]) =>
                shape.component.options.some(choice => Object.hasOwn(choice.shape, name))))
            nested.component = z.looseObject({ type: z.enum(shape.component.options.map(item => item.shape.type.value)),
                ...fields }).optional()
        }
        if ("changes" in shape && "componentId" in shape) {
            const keys = Object.keys(shape.changes.shape).filter(k => Object.hasOwn(shared, k))
            if (keys.length) nested.changes = z.looseObject(Object.fromEntries(keys.map(k => [k, shared[k]!.nullable()]))).optional()
        }
    }
    // The two edits share the key "changes". Layout patches have only scalar
    // options, so they cannot contribute nested fields but would shadow the
    // requested component.update definitions in the generic outline.
    const fields = requestedFields(step, entries.filter(entry => entry.shape.type.value !== "layout.patch"), "operation", nested)
    const operations = step.checkpoint ? entries : step.componentOnly ? [...entries.map(entry => "componentId" in entry.shape && "changes" in entry.shape
        ? z.strictObject({ ...entry.shape, changes: changesSchema({ ...entry.shape.changes.shape, rowEdit: protectedChanges.rowEdit }) })
        : entry), labelColumns.omit({ part: true })] :
        step.target === "edit" ? publicOperationContracts : entries
    const items = variants(operations, "type", fields)
    const changes = z.array(items).min(1).max(MAX_EDIT_OPERATIONS)
    const common = { ...deliveryOptions, taskProgress: progressOutline }
    if (step.componentOnly) return z.strictObject({ ...common, operations: changes })
    const docs = z.looseObject({ type: z.enum(componentTypes), ...simpleFields, ...components }).describe(componentKeys)
    const create = proposalDocument(optionalRead, true, false, docs).omit({ version: true })
    const replace = proposalDocument(editRead, false, false, docs.required({ id: true, title: true }).describe("除占位符外，替换文档的每个组件必须提供 queryId。")).omit({ version: true }).required({ title: true })
    return z.strictObject({
        ...common, operations: changes.optional(), placement: workspaceOperationsSchema.shape.placement,
        create: create.optional(), ...(step.target === "edit" && { replace: replace.optional() }),
    })
}

export function workspaceContract(step: ToolStep) {
    if (step.target === "count") return {
        inputSchema: count, outline: z.strictObject({
            operations: z.array(z.strictObject({ type: z.literal("component.update"), componentId: text, changes: countEditSchema })).length(1),
            followUp, taskProgress: progressOutline, allOrNothing: deliveryOptions.allOrNothing,
        }), description: "仅通过 component.update 调整当前计数卡，changes 提供要修改的属性。",
    }
    const read = sqlReadInputSchema
    const api = step.evidence.has("apiAction")
    const create = creation(proposalDocument(read, true, api), step.target !== "new")
    if (step.target === "new") {
        const fields = requestedFields(step, componentContracts, "component", { ...shared, ...repeated })
        const items = variants(creationComponents, "type", { ...simpleFields, ...fields })
        const document = proposalDocument(creationRead.describe(outline(newRead)), true, api, items).omit({ version: true })
        return {
            inputSchema: create, outline: z.strictObject({ ...deliveryOptions, create: document, taskProgress: progressOutline }),
            description: "提交 create 对象新建工作台。版本由系统管理。" + bindingGuide,
        }
    }
    const { entries, schema } = editContract(step)
    const update = operations(schema)
    const inputSchema = step.componentOnly ? update : step.target === "insert"
        ? z.discriminatedUnion("mode", [update, create])
        : z.discriminatedUnion("mode", [update, create, replacement(proposalDocument(read, false, false))])
    const help = step.checkpoint ? "暂存后仅可使用当前列出的普通操作。不能在暂存稿上执行原工作台的专属操作。" : step.componentOnly ? "仅调整选中组件。componentScope.rowEdit 可用时可单独用 changes.rowEdit 布尔值切换行编辑入口。" : step.target === "insert"
        ? "仅允许独立追加，只引用本批查询。" + (step.partialEdit ? "也可单独修改可见组件标题和列展示。" : "")
        : "整页替换用 replace。复制、派生、命名、所属明细和操作入口独立提交。表格列宽用 changes.columns，图表下钻用 changes.drilldown。"
    return { inputSchema, outline: editOutline(step, entries),
        description: "修改当前工作台用 operations 数组。" + help +
            (step.componentOnly ? "" : "独立新建用 create。一次只选一种。") + bindingGuide }
}
