import { draftDiagnostics } from "./draft-validation.js"
import { filterSchema, querySchema, type WorkspaceQuery } from "../../shared/schemas/workspace-query.js"
import { validateFilterOperands } from "../datasources/query.js"
import { validateFixedFilters } from "../datasources/filter-values.js"
import { controlField } from "../datasources/field-capabilities.js"
import { ServiceError } from "../errors.js"
import type { Turn } from "./turn-loop.js"
import type { ModelStep } from "./schemas/model-output.js"
import { filterCorrectionsSchema } from "./schemas/field-correction.js"
import { declarations } from "./tools/declarations.js"
import { aiFailure } from "./failure.js"
import type { FieldCorrection } from "./field-correction.js"
import type { WorkspaceDraftIssue } from "./tools/types.js"
import { checkDelivery } from "./turn-recovery.js"
import { validateQueryBinding } from "../workspaces/runtime-validation.js"
import { protectedFilterToken } from "./workspace-filter-values.js"
import { rejectedInput, schemaFeedback } from "./validation-feedback.js"

type Call = Extract<ModelStep, { kind: "call" }>
type Filter = WorkspaceQuery["filters"][number]
type RecordInput = Record<string, unknown>
function object(input: unknown): input is RecordInput {
    return !!input && typeof input === "object" && !Array.isArray(input)
}

// Only patch operands on the model's own input. Never copy a server-restored
// query, protected default, value, or an exception into a new model request.
function locate(turn: Turn, step: Call, having: boolean) {
    const { args } = step
    const target = turn.candidates.task
    const locations: { input: RecordInput; filter: Filter; kind: string; table: string; operator: boolean }[] = []
    // The projected binding includes server-only enum constraints. They
    // participate in validation but must never appear in model feedback.
    const observed = turn.candidates.evidence.project(turn.scope.bindings)
    function outputColumns(owner: RecordInput) {
        const query = querySchema.safeParse(owner).data
        if (!query?.having?.length || query.api || query.sql) return
        try {
            // Reuse the validated aggregate types from observed columns. Opaque
            // operands cannot be type checked against their original columns.
            const filters = query.filters.filter(filter => !protectedFilterToken(filter.value))
            return validateQueryBinding({ ...query, filters, having: [] }, observed).outputTable.columns
        } catch (error) {
            if (!(error instanceof ServiceError)) throw error
        }
    }
    function inspect(owner: RecordInput, list: unknown) {
        const { datasourceId, table } = owner
        if (typeof datasourceId !== "string" || typeof table !== "string" || !Array.isArray(list)) return
        const dataset = turn.scope.getDataset(datasourceId, table)
        const known = turn.candidates.evidence.observedColumns(datasourceId, table)
        if (!dataset || !known || dataset.api) return
        const columns = having ? outputColumns(owner) : observed.get(datasourceId)?.tables.find(item => item.name === table)?.columns
        if (!columns) return
        for (const [position, input] of list.entries()) {
            if (!object(input)) continue
            const filter = filterSchema.safeParse(input).data
            if (!filter || protectedFilterToken(filter.value) || !having && !known.has(filter.field)) continue
            const column = columns.find(c => c.name === filter.field)
            if (!column || column.capabilities?.masked || column.capabilities?.filter === false || column.capabilities?.read === false) continue
            const type = controlField(column.type, dataset.engine)
            if (!type) continue
            try {
                validateFilterOperands(filter)
                validateFixedFilters([filter], { name: table, columns: [column] }, dataset.engine)
            } catch (error) {
                if (!(error instanceof ServiceError) || error.reason !== "workspace_invalid_filter_operand") throw error
                // An aggregate alias comes from the proposal, not the metadata.
                // Refer to its position without replaying a free-form alias.
                const descriptor = having ? { ...filter, field: `having[${position}]` } : filter
                const requiresEquality = type.kind === "uuid" || type.kind === "enum"
                const operator = filter.value === null || filter.operator === "contains" && type.kind !== "text" ||
                    requiresEquality && filter.operator !== "eq"
                locations.push({ input, filter: descriptor, kind: type.kind, table, operator })
            }
        }
    }
    if (step.tool === "query_dataset") inspect({ datasourceId: args.sourceId, table: args.tableName }, args.filters)
    else if (object(args.candidate)) {
        const candidate = args.candidate
        const operations = Array.isArray(candidate.operations) ? candidate.operations.filter(object) : []
        const queries = (Array.isArray(candidate.queries) ? candidate.queries :
            operations.filter(o => o.type === "query.add").map(o => o.query)).filter(object)
        const binding = (id: unknown) => queries.find(q => q.id === id) ?? target.visibleQuery(id)
        for (const query of queries) inspect(query, having ? query.having : query.filters)
        if (having) return locations
        for (const op of operations) {
            const query = binding(op.queryId)
            if (op.type === "query.addFilter" && query) inspect(query, [op.filter])
            if (op.type === "component.update" && object(op.changes)) {
                const owner = target.visibleComponentQuery(op.componentId)
                if (owner) inspect(owner, op.changes.filters)
            }
        }
        const views = Array.isArray(candidate.components) ? candidate.components :
            operations.filter(op => op.type === "component.add").map(op => op.component)
        for (const view of views) {
            if (!object(view)) continue
            const owner = binding(view.queryId)
            if (owner) inspect(owner, view.filters)
        }
        const selected = target.visibleComponentQuery(turn.targetId)
        if (args.mode === "count" && selected) inspect(selected, candidate.filters)
    }
    return locations
}

export async function correctFilter(turn: Turn, step: Call, issue: WorkspaceDraftIssue): Promise<FieldCorrection | undefined> {
    const having = issue.path.includes("having")
    if (issue.code !== "invalid_binding" || !issue.path.includes("value") || !having && !issue.path.includes("filters")) return
    const copy = structuredClone(step)
    const locations = locate(turn, copy, having)
    if (!locations.length) return
    const first = locations[0]!
    turn.candidates.task.bindingFailure = `「${first.filter.field}」的固定条件与 ${first.kind} 类型不兼容。`
    if (!turn.tools.remainingCalls || !turn.budget.correct()) return
    await checkDelivery(turn)
    turn.options.onDraftRejected?.(draftDiagnostics([issue]))
    turn.options.record?.({ kind: "decision", reason: "repair" })
    const schema = filterCorrectionsSchema(locations)
    return {
        tools: declarations([{ name: "repair_workspace", description:
            "只修正指定条件，保持业务口径。依据字段类型、用户说明和已核实的取值。无法确定业务取值时问一个问题。", inputSchema: schema, rawInput: true }]),
        apply(answer) {
            if (answer.kind !== "call" || answer.tool !== "repair_workspace" || !turn.tools.withinInput(answer.args)) throw aiFailure("ai_invalid_workspace")
            const parsed = schema.safeParse(answer.args)
            if (!parsed.success) throw rejectedInput(schemaFeedback(parsed.error))
            const fixes = parsed.data
            for (const [index, location] of locations.entries()) {
                const fix = fixes["fix" + (index + 1)]!
                Object.assign(location.input, fix)
            }
            if (!turn.tools.withinInput(copy.args)) throw aiFailure("ai_context_too_large")
            return copy
        },
    }
}
