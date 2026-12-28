import { z } from "zod"
import { WORKSPACE_DOCUMENT_VERSION, WORKSPACE_QUERY_FILTER_LIMIT, workspaceProposalSchema } from "../../../shared/schemas/workspace.js"
import { periodSchema, timeRangeSchema } from "../../../shared/schemas/time-range.js"
import { chartTimeSchema } from "../../../shared/schemas/workspace-blocks/chart.js"
import { recordViewSchema } from "../../../shared/schemas/workspace-blocks/record-view.js"
import { MAX_REPLAY_OPERATIONS, workspaceOperationsSchema } from "../../workspaces/editing/schemas/operations.js"
import type { EditPlan } from "../../workspaces/editing/schemas/edit-plan.js"
import type { ToolStep } from "../tools/types.js"
import { countEditSchema } from "./model-output.js"
import { proposalControlSchema } from "./control-intent.js"
import { apiReadInputSchema, editedViewSchema, modelReadSchema, proposalSchema, sqlReadInputSchema } from "./workspace-tool-input.js"
import { outline, variants } from "./tool-outline.js"
import { embeddedFields, requestedFields } from "./proposal-outline.js"

// The model submits controls and native queries. The binding phase constructs
// stored controls, derived SQL outputs, mapping snapshots and API revisions.
function byType<T extends z.ZodObject>(entries: readonly T[]) {
    const [first, ...others] = entries
    if (!first) throw new Error("Missing model input variants")
    return z.discriminatedUnion("type", [first, ...others])
}

const controls = z.array(proposalControlSchema).max(8).optional()
const pageFilters = z.array(proposalControlSchema).min(1).max(8).optional().describe("相同 id 共享输入，逐个声明接收组件。")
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
        ...(retain && "period" in shape && { period: retainedPeriod }),
        ...(retain && "time" in shape && { time: retainedTime }),
        ...(retain && "recordView" in shape && { recordView: retainedView }),
    })
}

const components = workspaceProposalSchema.shape.components.element.options
export const componentContracts = components.map(item => componentInput(item))
const retainedComponents = byType(components.map(item => componentInput(item, true)))
const operationEntries = workspaceOperationsSchema.shape.operations.element.options
const nonEmpty = "请提供需要修改的属性。"
function changesSchema(fields: z.ZodRawShape) {
    return z.strictObject(fields).refine(changes => Object.values(changes).some(value => value !== undefined),
        { message: nonEmpty, params: { publicReason: nonEmpty } })
}
function operationInput(entry: typeof operationEntries[number], view = false) {
    const { shape } = entry
    if ("query" in shape) return z.strictObject({ ...shape, query: modelReadSchema })
    if ("component" in shape) return z.strictObject({ ...shape,
        component: byType(shape.component.options.map(item => componentInput(item, view && item.shape.type.value === "chart"))) })
    if ("changes" in shape) return z.strictObject({ ...shape, changes: changesSchema({
        ...shape.changes.shape,
        recordView: editedViewSchema.nullish(),
        controls: controls.nullable().describe(shape.changes.shape.controls.description!),
        pageFilters: pageFilters.nullable(),
    }) })
    return entry
}
export const operationContracts = operationEntries.map(item => operationInput(item))
const viewOperations = operationEntries.map(item => operationInput(item, true))

type Entry = typeof operationContracts[number]
const batch = (operation: z.ZodType, placement = true, staged = false) => z.strictObject({
    ...(placement && { placement: workspaceOperationsSchema.shape.placement }),
    operations: z.array(operation).min(1).max(staged ? MAX_REPLAY_OPERATIONS : WORKSPACE_QUERY_FILTER_LIMIT),
})

export const modelOperations = batch(byType(operationContracts))
const increment = operationContracts.filter(({ shape }) =>
    shape.type.value === "component.add" || shape.type.value === "query.add" || shape.type.value === "layout.update")
const local = operationContracts.flatMap<Entry>(entry => {
    const { shape } = entry
    if ("changes" in shape) {
        const { title, columns } = shape.changes.shape
        return [z.strictObject({ ...shape, changes: changesSchema({ title, columns }) })]
    }
    return shape.type.value === "table.columns" || shape.type.value === "component.rename" ? [entry] : []
})
const scoped = operationContracts.flatMap<Entry>(entry => {
    const { shape } = entry
    if ("changes" in shape) {
        const { form: _protected, ...editable } = shape.changes.shape
        return [z.strictObject({ ...shape, changes: changesSchema(editable) })]
    }
    return shape.type.value === "query.replace" || shape.type.value === "layout.update" ||
        shape.type.value === "component.rename" || shape.type.value === "column.format" ||
        shape.type.value === "column.width" || shape.type.value === "table.columns" ? [entry] : []
})

const { followUp, presentation, checkpoint, taskProgress } = proposalSchema.shape
const common = { followUp, presentation, checkpoint, taskProgress }
const progressOutline = z.strictObject({
    items: z.array(taskProgress.unwrap().shape.items.element.pick({ id: true, requirement: true, status: true }).loose()),
}).optional().describe("按需附 componentIds、dependsOn、reason、suggestion。")
function operations(candidate: z.ZodType) {
    return z.strictObject({ ...common, mode: z.literal("operations"), candidate })
}
const count = z.strictObject({ followUp, taskProgress, mode: z.literal("count"), candidate: countEditSchema })
const reference = z.strictObject({ id: sqlReadInputSchema.shape.id }).describe("引用当前可见的原查询")
const apiActions = workspaceProposalSchema.shape.apiActions.describe("仅用已发现的 id、datasourceId、operationId。仅有操作时 queries 和 components 填空数组。")
const modelComponents = byType(componentContracts)
const { shared, common: repeated } = embeddedFields(componentContracts)
const actionOutline = z.array(z.looseObject({})).max(20).optional().describe("已核实的操作引用。详见 actions 参数。")

export function proposalDocument(read: z.ZodType, create: boolean, api: boolean, short?: z.ZodType) {
    return workspaceProposalSchema.omit({ apiActions: true }).extend({
        queries: z.array(create ? read : z.union([read, reference])).max(20),
        components: z.array(short ?? (create ? modelComponents : retainedComponents)).max(40),
        ...(short && { actions: actionOutline }),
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
export const creationOverview = creation(proposalDocument(
    z.looseObject({ id: sqlReadInputSchema.shape.id, datasourceId: sqlReadInputSchema.shape.datasourceId }),
    true, false, z.looseObject({ type: z.enum(components.map(item => item.shape.type.value)) }),
), false).extend({ taskProgress: progressOutline })
function replacement(candidate: z.ZodType) {
    return z.strictObject({ ...common, mode: mode.replace, candidate })
}

function editContract(step: ToolStep, staged = false) {
    if (step.componentOnly) return { entries: scoped, schema: batch(byType(scoped), false, staged) }
    if (step.target === "edit" && step.editPlan?.actions.some(action => action.kind === "copy" || action.kind === "addView")) {
        return { entries: viewOperations, schema: batch(byType(viewOperations)) }
    }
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

// A focused outline describes the plan the model supplied. It grants no
// authority and cannot replace scope, input, binding or final-diff validation.
function focusedOperations(step: ToolStep, plan: EditPlan, read: z.ZodType) {
    const actions = plan.actions
    if (actions.every(action => action.kind === "update" && action.aspect === "query")) {
        const entry = operationContracts.find(entry => entry.shape.type.value === "query.replace")!
        return operations(batch(z.strictObject({ ...entry.shape, query: read }), false))
    }
    if (actions.every(action => action.kind === "update")) {
        const keys = new Set<string>(actions.map(a => a.aspect === "countFilters" ? "filters" : a.aspect))
        const update = operationContracts.find(entry => "changes" in entry.shape)?.shape
        if (!update || !("changes" in update)) return
        const fields = Object.entries(update.changes.shape).filter(([name]) => keys.has(name))
        if (keys.size !== fields.length) return
        const patch = z.strictObject({ ...update, changes: changesSchema(Object.fromEntries(fields)) })
        if (keys.has("columns")) {
            const columns = operationContracts.find(entry => entry.shape.type.value === "table.columns")!
            return operations(batch(z.union([patch, columns]), false))
        }
        return operations(batch(patch, false))
    }
    const types = new Set<string>()
    let count = 0
    for (const action of actions) {
        if (action.kind !== "add" && action.kind !== "addView") return
        const outputs = action.kind === "add" ? action.outputs : ["chart"]
        count += outputs.length
        if (2 * count > WORKSPACE_QUERY_FILTER_LIMIT) return
        for (const output of outputs) {
            if (output === "table" || output === "detail") return
            types.add(output === "metric" || output === "count" ? output : "chart")
        }
    }
    const entries = increment.map(entry => {
        const { shape } = entry
        if ("component" in shape) {
            const choices = shape.component.options.filter(option => types.has(option.shape.type.value))
            const fields = Object.fromEntries(Object.entries(shared).filter(([key]) => choices.some(c => key in c.shape)))
            return z.strictObject({ ...shape, component: variants(choices, "type", requestedFields(step, choices, "component", fields)) })
        }
        return "query" in shape ? z.strictObject({ ...shape, query: read }) : entry
    })
    return operations(batch(z.union(entries)))
}

// Native tools require an object root. Preserve the discriminant on the wire
// and tie it to the corresponding candidate, including independent creation.
function editOutline(step: ToolStep, entries: Entry[], read: z.ZodType) {
    const components = requestedFields(step, componentContracts, "component", shared)
    const nested: Record<string, z.ZodType> = {}
    for (const { shape } of entries) {
        if ("component" in shape) {
            const fields = Object.fromEntries(Object.entries(components).filter(([name]) =>
                shape.component.options.some(choice => Object.hasOwn(choice.shape, name))))
            nested.component = z.looseObject(fields).optional()
        }
        if ("changes" in shape) {
            const keys = Object.keys(shape.changes.shape).filter(k => Object.hasOwn(shared, k))
            if (keys.length) nested.changes = z.looseObject(Object.fromEntries(keys.map(k => [k, shared[k]!.nullable()]))).optional()
        }
    }
    const fields = requestedFields(step, entries, "operation", nested)
    const edits = batch(variants(entries, "type", fields), !step.componentOnly)
    if (step.componentOnly) return operations(edits.describe("query " + read.description))
    const replace = step.target === "edit"
    const items = variants(componentContracts, "type", components)
    return z.strictObject({
        followUp: followUp.describe("附说明或追问时填 true。"),
        presentation: presentation.describe("实时查询用 live，普通草稿省略。"),
        checkpoint: checkpoint.describe("仅暂存时填 true。"),
        taskProgress: progressOutline, independent: independent.optional().describe("仅独立创建填 true。"),
        mode: z.enum(replace ? ["operations", "create", "replace"] : ["operations", "create"]),
        candidate: z.union([
            edits.describe("operations 模式。component.add 不接受 placeholder 或 rowsFrom。"),
            proposalDocument(read, true, false, items).describe("create 模式" + (replace ? "，replace 还可以按 {id} 复用查询" : "")),
        ]),
    }).meta({ allOf: [
        { if: { properties: { mode: { const: "operations" } } },
            then: { properties: { candidate: { required: ["operations"] } } },
            else: { properties: { candidate: { required: ["version", "queries", "components"] } } } },
        { if: { properties: { mode: { const: "create" } } },
            then: { required: ["independent"] }, else: { not: { required: ["independent"] } } },
    ] })
}

export function workspaceContract(step: ToolStep) {
    if (step.target === "count") return { inputSchema: count, description: "仅调整当前计数卡，mode=count。至少提供一个需要修改的属性。" }
    const reads = step.sqlSources.length && !step.apiSources.length ? [sqlReadInputSchema]
        : step.apiSources.length && !step.sqlSources.length ? [apiReadInputSchema] : modelReadSchema.options
    const read = reads.length === 1 ? reads[0]! : z.union(reads)
    const short = z.looseObject({ id: sqlReadInputSchema.shape.id }).describe(reads.map(r => outline(r)).join(" | "))
    const api = step.evidence.has("apiAction")
    const create = creation(proposalDocument(read, true, api), step.target !== "new")
    const details = "组件 queryId 引用查询。count 数结果行，metric.field 绑聚合输出。columns 填 [{field,label}]。新 controls 和 pageFilters 填 [{field,operator}]，field 绑定输出名（含别名）。筛选输出时省略 inputs，筛选主表原始列时才在 inputs 填真实列名。operator 按该列 controlOperators 选择。复杂参数按需查 contract。"
    if (step.target === "new") {
        const fields = requestedFields(step, componentContracts, "component", { ...shared, ...repeated })
        const items = variants(componentContracts, "type", fields)
        return {
            inputSchema: create, outline: creation(proposalDocument(short, true, api, items), false),
            description: "用 create 新建工作台，version=" + WORKSPACE_DOCUMENT_VERSION + "。" + details,
        }
    }
    const { entries, schema } = editContract(step)
    const update = operations(schema)
    const inputSchema = step.componentOnly ? update : step.target === "insert"
        ? z.discriminatedUnion("mode", [update, create])
        : z.discriminatedUnion("mode", [update, create, replacement(proposalDocument(read, false, false))])
    const focus = step.target === "edit" && step.editPlan && focusedOperations(step, step.editPlan, short)
    const help = step.componentOnly ? "仅调整选中组件。" : step.target === "insert"
        ? "仅允许独立追加。" + (step.partialEdit ? "也可单独修改可见组件标题和列展示。" : "")
        : "replace 整页替换，query.replace 需完整查询。"
    return { inputSchema, outline: focus ? focus.extend({ taskProgress: progressOutline }) : editOutline(step, entries, short),
        description: "用 operations 提交增量。" + (focus ? "按已提交的计划填写。更换计划请重新规划。" : help +
            (step.componentOnly ? "" : "独立结果用 create 并填 independent=true。")) + details }
}
