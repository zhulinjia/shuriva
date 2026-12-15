import { workspaceDocumentSchema, type WorkspaceDocument, type WorkspaceQuery } from "../../shared/schemas/workspace.js"
import { resolveQueryTable } from "../datasources/query.js"
import { ServiceError } from "../errors.js"
import { matchesEdit, type EditTarget } from "../workspaces/editing/operations.js"
import { getWorkspaceComponentBinding, validateWorkspaceComponentBinding, validateWorkspaceBindings, type WorkspaceBindingSources } from "../workspaces/runtime-validation.js"
import { confirmsControlDefault, mentionsCountFilterValue } from "./count-filter-evidence.js"
import type { WorkspaceDraftIssue } from "./tools/types.js"
import { restoreFilters, type redactFilters } from "./workspace-filter-values.js"

const TEMPLATE_VARIABLE = /^\{\{\s*[\p{L}_][\p{L}\p{N}_.-]*\s*\}\}$/u
const DRAFT_SCHEMA_PROPERTIES = new Set([
    "width", "order", "pin", "hidden", "wrap", "align", "group", "hint",
    "precision", "currency", "scale", "timeZone", "dictionary", "rules", "color", "when", "scope", "join", "compareField", "values", "bold", "icon",
    "version", "title", "description", "queries", "components", "id", "datasourceId", "table", "fields",
    "filters", "field", "operator", "value", "orderBy", "direction", "limit", "offset", "type", "queryId",
    "columns", "format", "controls", "label", "valueType", "rowsFrom", "operation", "rowFrom", "componentId", "keyField", "filtersFrom", "tableId", "controlIds",
    "display", "props", "defaultValue", "lookup", "relationId", "as", "operations", "actions", "trigger", "event",
    "groupBy", "having", "timeBucket", "unit", "aggregates", "fn", "distinct", "chartType", "xField", "yField",
])
const BINDING_PROBLEM_PATHS: Record<string, readonly string[]> = {
    workspace_invalid_chart_binding: ["components", "yField"],
    workspace_invalid_query: ["components", "queryId"],
    workspace_source_unavailable: ["queries", "datasourceId"],
    workspace_field_unavailable: ["queries", "fields"],
    workspace_invalid_filter_operand: ["queries", "filters", "value"],
    workspace_invalid_count_filter: ["components", "filters", "value"],
    workspace_invalid_control_binding: ["components", "controls"],
    workspace_invalid_rows_binding: ["components", "rowsFrom"],
    workspace_invalid_row_binding: ["components", "rowFrom"],
}

export type WorkspaceDraftDiagnostic = Pick<WorkspaceDraftIssue, "code" | "path">

export function draftDiagnostics(issues: readonly WorkspaceDraftIssue[]): WorkspaceDraftDiagnostic[] {
    return issues.map(({ code, path }) => ({
        code,
        path: path.map((part) => typeof part === "number" || DRAFT_SCHEMA_PROPERTIES.has(part) ? part : "*"),
    }))
}

export type DraftRequest = { instruction: string; goal?: string; clarification?: string }

export function checkDraft(
    candidate: unknown,
    redacted: ReturnType<typeof redactFilters>,
    sources: WorkspaceBindingSources,
    { instruction, goal, clarification }: DraftRequest,
    targetComponentId?: string,
    previousQueries?: ReadonlyMap<string, WorkspaceQuery>,
    target?: EditTarget,
): { document: WorkspaceDocument; proposed: WorkspaceDocument } | { issues: WorkspaceDraftIssue[] } {
    const parsed = workspaceDocumentSchema.safeParse(candidate)
    if (!parsed.success) {
        return {
            issues: parsed.error.issues.slice(0, 10).map((issue) => ({
                code: "invalid_document",
                path: issue.path.filter((part): part is string | number => typeof part !== "symbol"),
                message: "检查该位置的属性、值类型及引用。",
            })),
        }
    }
    if (target && (!redacted.current || !matchesEdit(redacted.current, parsed.data, target))) {
        return { issues: [{ code: "invalid_document", path: ["operations"], message: "草稿包含本次编辑目标以外的修改。" }] }
    }
    if (!targetComponentId) {
        for (const [index, query] of parsed.data.queries.entries()) {
            for (const [position, filter] of query.filters.entries()) {
                if (typeof filter.value !== "string" || !TEMPLATE_VARIABLE.test(filter.value.trim()) || instruction.includes(filter.value)) continue
                return { issues: [{ code: "invalid_filter", path: ["queries", index, "filters", position, "value"],
                    message: "固定筛选必须使用具体值。用户填写的条件应配置为筛选控件。" }] }
            }
        }
    }
    let document
    try {
        document = restoreFilters(parsed.data, redacted.values, { instruction, targetComponentId })
    } catch {
        return { issues: [{ code: "invalid_filter", path: ["queries"], message: "请保留原筛选占位符与其查询、字段和运算的绑定。" }] }
    }
    try {
        if (targetComponentId) validateWorkspaceComponentBinding(getWorkspaceComponentBinding(document, targetComponentId), sources)
        else validateWorkspaceBindings(document, sources, previousQueries)
    } catch (error) {
        const message = error instanceof ServiceError ? error.message : "检查查询、组件和数据字段的绑定。"
        const reason = error instanceof ServiceError && error.reason
        const path = reason && Object.hasOwn(BINDING_PROBLEM_PATHS, reason) ? BINDING_PROBLEM_PATHS[reason]! : []
        return { issues: [{ code: "invalid_binding", path, message }] }
    }
    // Each user message can establish a literal for a new count filter.
    // Only this turn's instruction can authorize removing or replacing a protected value above.
    const statements = [instruction, goal, clarification].filter((text): text is string => !!text)
    const issues = checkGeneratedFilters(parsed.data, redacted, sources, statements, targetComponentId)
    if (issues.length) return { issues }
    return { document, proposed: parsed.data }
}

/** Validate new literals only after the plan has passed both visibility and observation checks. */
export function unconfirmedQueryValue(
    proposed: WorkspaceDocument, protectedValues: ReturnType<typeof redactFilters>["values"],
    sources: WorkspaceBindingSources, request: DraftRequest,
): WorkspaceDraftIssue | undefined {
    const statements = [request.instruction, request.goal, request.clarification].filter((item): item is string => !!item)
    if (proposed.version === 2) {
        for (const [index, component] of proposed.components.entries()) {
            if (component.type !== "table") continue
            for (const [position, control] of (component.controls ?? []).entries()) {
                const { defaultValue: value, field } = control
                if (value === undefined || protectedValues.has(value)) continue
                if (confirmsControlDefault(statements, field, control.label, value)) continue
                return {
                    code: "unconfirmed_query_value", path: ["components", index, "controls", position, "defaultValue"],
                    message: `请确认字段「${field}」的初始筛选值，或指定不设置初始筛选。`,
                }
            }
        }
    }
    for (const [index, query] of proposed.queries.entries()) {
        const source = sources.get(query.datasourceId)!
        const { table } = resolveQueryTable(query, source.tables, source.engine, source.relations)
        for (const clause of ["filters", "having"] as const) {
            for (const [position, filter] of (query[clause] ?? []).entries()) {
                if (typeof filter.value === "string" && protectedValues.has(filter.value)) continue
                const note = clause === "filters" && table.columns.find(({ name }) => name === filter.field)?.description
                if (statements.some((text) => mentionsCountFilterValue(text, filter))
                    || (note && mentionsCountFilterValue(note.slice(0, 350), filter, true))) continue
                return {
                    code: "unconfirmed_query_value", path: ["queries", index, clause, position, "value"],
                    message: clause === "having"
                        ? `请确认「${query.table}」的汇总列「${filter.field}」应使用什么筛选阈值？`
                        : `要筛选「${query.table}」的记录，字段「${filter.field}」应取什么值？请用“字段名=实际值”补充。`,
                }
            }
        }
    }
}

function checkGeneratedFilters(
    candidate: WorkspaceDocument,
    redacted: ReturnType<typeof redactFilters>,
    sources: WorkspaceBindingSources,
    statements: readonly string[],
    targetComponentId?: string,
): WorkspaceDraftIssue[] {
    const { current } = redacted
    const issues: WorkspaceDraftIssue[] = []
    if (candidate.version !== 2) return issues.slice(0, 10)

    for (const [index, component] of candidate.components.entries()) {
        if (targetComponentId && component.id !== targetComponentId) continue
        if (component.type === "count" && component.filters?.length) {
            const query = candidate.queries.find(({ id }) => id === component.queryId)
            const source = query && sources.get(query.datasourceId)
            const table = source && query && resolveQueryTable(query, source.tables, source.engine, source.relations).table
            for (const [filterIndex, filter] of component.filters.entries()) {
                const value = filter.value
                // Bound tokens have already been restored and type-checked by checkDraft.
                if (typeof value === "string" && redacted.values.has(value)) continue
                const column = table?.columns.find(({ name }) => name === filter.field)
                const placeholder = typeof value === "string" && TEMPLATE_VARIABLE.test(value.trim())
                if (placeholder || (!statements.some((text) => mentionsCountFilterValue(text, filter)) && !mentionsCountFilterValue(column?.description ?? "", filter, true))) {
                    issues.push({
                        code: placeholder ? "invalid_filter" : "unconfirmed_filter_value",
                        path: ["components", index, "filters", filterIndex, "value"],
                        message: "计数卡专属筛选需要具体值。请根据用户原文或该字段的授权说明确认实际存储值。",
                    })
                }
            }
        }
        if (component.type !== "table" || !component.controls?.some(({ operator }) => operator === "range")) continue
        const previous = current?.version === 2 && current.components.find(({ id }) => id === component.id)
        const previousQuery = previous && previous.type === "table" && current?.queries.find(({ id }) => id === previous.queryId)
        const query = candidate.queries.find(({ id }) => id === component.queryId)
        const sameBinding = query && previousQuery && query.datasourceId === previousQuery.datasourceId && query.table === previousQuery.table
        const previousControls = sameBinding && previous && previous.type === "table" ? previous.controls ?? [] : []
        const rangeCounts = new Map<string, number>()
        for (const [controlIndex, control] of component.controls.entries()) {
            if (control.operator !== "range") continue
            const count = (rangeCounts.get(control.field) ?? 0) + 1
            rangeCounts.set(control.field, count)
            const previousCount = previousControls.filter(({ field, operator }) => field === control.field && operator === "range").length
            if (count <= Math.max(1, previousCount)) continue
            issues.push({
                code: "invalid_binding",
                path: ["components", index, "controls", controlIndex],
                message: "同一字段的范围控件已包含起始值和结束值，请合并为一个控件。",
            })
        }
    }
    return issues.slice(0, 10)
}
