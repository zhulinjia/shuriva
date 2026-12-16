import { workspaceDocumentSchema, type WorkspaceDocument, type WorkspaceQuery } from "../../shared/schemas/workspace.js"
import { resolveQueryTable } from "../datasources/query.js"
import { ServiceError } from "../errors.js"
import { matchesEdit, type EditTarget } from "../workspaces/editing/operations.js"
import { getWorkspaceComponentBinding, validateWorkspaceComponentBinding, validateWorkspaceBindings, type WorkspaceBindingSources } from "../workspaces/runtime-validation.js"
import { confirmsControlDefault, mentionsCountFilterValue, nullFilterDecision } from "./count-filter-evidence.js"
import type { WorkspaceDraftIssue } from "./tools/types.js"
import { replayPageDefaults, restoreFilters, type redactFilters } from "./workspace-filter-values.js"

const TEMPLATE_VARIABLE = /^\{\{\s*[\p{L}_][\p{L}\p{N}_.-]*\s*\}\}$/u
const DRAFT_SCHEMA_PROPERTIES = new Set([
    "editPlan", "fieldLabels", "layout", "width", "order", "pin", "hidden", "wrap", "align", "group", "hint",
    "precision", "currency", "scale", "timeZone", "dictionary", "rules", "color", "when", "scope", "join", "compareField", "values", "bold", "icon",
    "version", "title", "description", "queries", "components", "id", "datasourceId", "table", "fields",
    "filters", "field", "operator", "value", "orderBy", "direction", "limit", "offset", "type", "queryId",
    "columns", "format", "controls", "label", "valueType", "rowsFrom", "operation", "rowFrom", "componentId", "keyField", "filtersFrom", "tableId", "controlIds",
    "display", "props", "defaultValue", "lookup", "relationId", "as", "operations", "actions", "trigger", "event",
    "groupBy", "having", "timeBucket", "unit", "aggregates", "fn", "distinct", "chartType", "xField", "yField",
    "time", "range", "from", "to", "fill", "series", "splitBy", "axis", "mark",
    "appearance", "legend", "grid", "labels", "smooth", "height", "palette", "xTitle", "yTitle",
    "analysis", "comparison", "cumulative", "movingAverage", "summary", "top", "share", "target", "warning", "anomaly", "links",
])
const BINDING_PROBLEM_PATHS: Record<string, readonly string[]> = {
    workspace_invalid_params: ["queries"],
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
    { instruction }: DraftRequest,
    targetComponentId?: string,
    previousQueries?: ReadonlyMap<string, WorkspaceQuery>,
    target?: EditTarget,
    plannedCountId?: string,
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
        // Only a replayed removal can retire the deleted owner's private filters.
        // A batch that also adds a replacement must still preserve every token.
        const removing = target?.type === "structure" && target.operations.some((op) => op.type === "component.remove")
            && !target.operations.some((op) => op.type === "component.add" || op.type === "query.add")
        const bound = target?.type === "structure" ? replayPageDefaults(redacted, parsed.data) : redacted.values
        const values = removing ? new Map([...bound].filter(([, { kind, owner }]) =>
            (kind === "query" || kind === "having" || kind === "sql" ? parsed.data.queries : parsed.data.components).some(({ id }) => id === owner),
        )) : bound
        // A uniquely planned count may replace its own filters. This never narrows
        // validation to a single component or skips the rest of the document.
        document = workspaceDocumentSchema.parse(restoreFilters(parsed.data, values, {
            instruction, targetComponentId: targetComponentId ?? plannedCountId,
        }))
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
    const issues = checkRangeControls(parsed.data, redacted.current, targetComponentId)
    if (issues.length) return { issues }
    return { document, proposed: parsed.data }
}

function confirmedFilter(statements: string[], filter: WorkspaceQuery["filters"][number], note?: string | false) {
    for (const text of statements) {
        if (filter.value !== null) {
            if (mentionsCountFilterValue(text, filter)) return true
        } else {
            const decision = nullFilterDecision(text, filter)
            if (decision !== undefined) return decision
        }
    }
    return !!note && mentionsCountFilterValue(note.slice(0, 350), filter, true)
}

// SQL NULL is a predicate, not a scalar value for the user to supply.
function nullQuestion(table: string, filter: WorkspaceQuery["filters"][number], path: WorkspaceDraftIssue["path"]): WorkspaceDraftIssue {
    const { field, operator } = filter
    const condition = field + (operator === "ne" ? " 非空" : " 为空")
    const labels = ["只统计 " + condition + "的记录", "不按 " + field + " 筛选"]
    return {
        code: "unconfirmed_query_value", path,
        message: `统计「${table}」时，是否只包含「${condition}」的记录？可以直接说明统计范围，无需填写具体值。`,
        options: labels.every((label) => label.length <= 255) ? labels.map((label) => ({ label })) : [],
    }
}

/** Validate new literals only after the plan has passed both visibility and observation checks. */
export function unconfirmedQueryValue(
    proposed: WorkspaceDocument, protectedValues: ReturnType<typeof redactFilters>["values"],
    sources: WorkspaceBindingSources, request: DraftRequest, targetComponentId?: string,
): WorkspaceDraftIssue | undefined {
    const statements = [request.instruction, ...(request.clarification?.split("\n").reverse() ?? []), request.goal].filter((item): item is string => !!item)
    const originalSql = (query: WorkspaceQuery) => {
        const token = query.sql && protectedValues.get(query.sql)
        return token && token.kind === "sql" ? { ...query, sql: String(token.value) } : query
    }
    if (proposed.version === 2) {
        for (const [index, component] of proposed.components.entries()) {
            if (targetComponentId && component.id !== targetComponentId) continue
            if (component.type === "count" && component.filters?.length) {
                const query = proposed.queries.find((item) => item.id === component.queryId)!
                const source = sources.get(query.datasourceId)!
                const { table } = resolveQueryTable(originalSql(query), source.tables, source.engine, source.relations)
                for (const [position, filter] of component.filters.entries()) {
                    if (typeof filter.value === "string" && protectedValues.has(filter.value)) continue
                    const path = ["components", index, "filters", position, "value"]
                    if (typeof filter.value === "string" && TEMPLATE_VARIABLE.test(filter.value.trim())) {
                        return { code: "invalid_filter", path, message: "计数卡专属筛选需要具体值。" }
                    }
                    const note = table.columns.find(({ name }) => name === filter.field)?.description
                    if (confirmedFilter(statements, filter, note)) continue
                    if (filter.value === null) return nullQuestion(query.table, filter, path)
                    return { code: "unconfirmed_filter_value", path, message: "请根据用户原文或该字段的授权说明确认实际存储值。" }
                }
            }
            if (component.type === "placeholder") continue
            const local = component.type === "table" ? component.controls ?? [] : []
            for (const [position, control] of [...local, ...(component.pageFilters ?? [])].entries()) {
                const { defaultValue: value, field } = control
                if (value === undefined || protectedValues.has(value)) continue
                if (confirmsControlDefault(statements, field, control.label, value)) continue
                return {
                    code: "unconfirmed_query_value", path: ["components", index, position < local.length ? "controls" : "pageFilters", position < local.length ? position : position - local.length, "defaultValue"],
                    message: `请确认字段「${field}」的初始筛选值，或指定不设置初始筛选。`,
                }
            }
        }
    }
    if (targetComponentId) return
    for (const [index, query] of proposed.queries.entries()) {
        const source = sources.get(query.datasourceId)!
        const { table, dataset } = resolveQueryTable(originalSql(query), source.tables, source.engine, source.relations)
        if (query.sql && !protectedValues.has(query.sql) && dataset && (dataset.parameters.length || /\bnull\b/i.test(query.sql)) &&
            !statements.some(s => s.trim() === query.sql)) {
            return { code: "unconfirmed_query_value", path: ["queries", index, "sql"], message: "请先确认 SQL 中使用的常量和筛选值。" }
        }
        for (const clause of ["filters", "having"] as const) {
            for (const [position, filter] of (query[clause] ?? []).entries()) {
                if (typeof filter.value === "string" && protectedValues.has(filter.value)) continue
                const note = clause === "filters" && table.columns.find(({ name }) => name === filter.field)?.description
                if (confirmedFilter(statements, filter, note)) continue
                const path = ["queries", index, clause, position, "value"]
                if (filter.value === null) return nullQuestion(query.table, filter, path)
                return {
                    code: "unconfirmed_query_value", path,
                    message: clause === "having"
                        ? `请确认「${query.table}」的汇总列「${filter.field}」应使用什么筛选阈值？`
                        : `要筛选「${query.table}」的记录，字段「${filter.field}」应取什么值？也可以说明不需要这项筛选。`,
                }
            }
        }
    }
}

function checkRangeControls(
    candidate: WorkspaceDocument, current: WorkspaceDocument | null, targetComponentId?: string,
): WorkspaceDraftIssue[] {
    const issues: WorkspaceDraftIssue[] = []
    if (candidate.version !== 2) return issues.slice(0, 10)

    for (const [index, component] of candidate.components.entries()) {
        if (targetComponentId && component.id !== targetComponentId) continue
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
