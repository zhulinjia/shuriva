import type { DatasourceEngine } from "../../shared/schemas/datasource.js"
import type { DatasourceSchema } from "../../shared/schemas/datasource-metadata.js"
import { SOURCE_REPAIR_CHOICE_LIMIT, type SourceImpact, type SourceRepair, type SourceRepairResult } from "../../shared/schemas/source-repair.js"
import { workspaceDocumentSchema, type WorkspaceDocument, type WorkspaceQuery } from "../../shared/schemas/workspace.js"
import { ServiceError } from "../errors.js"
import { buildAiMetadata } from "../datasources/ai-metadata.js"
import { getWorkspaceComponentBinding, validateWorkspaceComponentBinding } from "./runtime-validation.js"
import { bindingMetadata } from "./runtime-source.js"
import { automaticRepair, projectionSql, directProjection, queryDependencies, visitDisplayFields, visitQueryFields, type FieldComponent } from "./field-bindings.js"

type Issue = SourceImpact["items"][number]["issues"][number]
type Mapping = SourceRepair["mappings"][number]
const key = (table: string, name: string) => JSON.stringify([table, name])

function components(document: WorkspaceDocument, query: WorkspaceQuery) {
    return document.components.filter((c): c is FieldComponent => c.type !== "placeholder" && c.queryId === query.id)
}

// Rank likely renames without deciding which field the user meant.
function suggestions(name: string, options: string[]) {
    const normalize = (value: string) => value.toLowerCase().replace(/[_\-\s]/g, "")
    const old = normalize(name)
    const score = (value: string) => {
        const candidate = normalize(value)
        if (old === candidate) return 3
        if (candidate.includes(old) || old.includes(candidate)) return 2
        return Number(candidate[0] === old[0])
    }
    return options.map(value => ({ value, rank: score(value) })).sort((a, b) => b.rank - a.rank)
        .slice(0, SOURCE_REPAIR_CHOICE_LIMIT).map(({ value }) => value)
}

function bindingProblem(document: WorkspaceDocument, item: FieldComponent, sources: Map<string, ReturnType<typeof bindingMetadata>>) {
    try {
        validateWorkspaceComponentBinding(getWorkspaceComponentBinding(document, item.id), sources, "stored")
    } catch (error) {
        if (!(error instanceof ServiceError)) throw error
        return "查询或展示绑定失效，请核对字段类型、关联、指标和权限。"
    }
}

function actionIssues(document: WorkspaceDocument, sourceId: string, schema: DatasourceSchema) {
    const issues: Issue[] = []
    for (const action of document.apiActions ?? []) {
        if (action.datasourceId !== sourceId) continue
        const current = schema.apiActions?.find(item => item.operationId === action.operationId)
        if (current?.revision === action.revision) continue
        issues.push({ componentId: action.id, title: current?.name ?? "接口操作", table: action.operationId,
            reason: "接口操作已停用或定义已变更，请核对并重新绑定。" })
    }
    for (const action of document.sqlActions ?? []) {
        if (action.datasourceId !== sourceId) continue
        issues.push({ componentId: action.id, title: action.title, table: "SQL 操作",
            reason: "请手动核对操作使用的表和字段。检查不会执行或改写 SQL。" })
    }
    return issues
}

function scanFields(document: WorkspaceDocument, sourceId: string, schema: DatasourceSchema, engine: DatasourceEngine) {
    const issues = actionIssues(document, sourceId, schema)
    const physical = new Map(schema.tables.map(t => [t.name, new Set(t.columns.map(c => c.name))]))
    const metadata = bindingMetadata({ engine, prepared: { id: sourceId, schema } }, false)
    const sources = new Map([[sourceId, metadata]])
    const accessible = buildAiMetadata(schema, schema.preferences, engine, sourceId).tables
    const blocked = new Set<string>()
    const occupied = new Map<string, Set<string>>()
    for (const query of document.queries.filter(q => q.datasourceId === sourceId)) {
        const { table } = query
        const items = components(document, query)
        const names = physical.get(table)
        const safe = automaticRepair(document, query, items, engine)
        const used = occupied.get(table) ?? new Set<string>()
        occupied.set(table, used)
        for (const item of items) {
            const target = { componentId: item.id, title: item.title, table }
            if (schema.warnings.length || !names) {
                issues.push({ ...target, reason: schema.warnings.length ? "结构不完整，请重新读取。" : "表已不存在，请重新绑定。" })
                continue
            }
            const dependencies = directProjection(query, engine) ? [...queryDependencies(query, item)] : []
            const missing = dependencies.filter(name => !names.has(name))
            if (missing.length) {
                for (const name of [...dependencies, ...query.fields]) used.add(name)
                for (const field of missing) {
                    if (!safe) blocked.add(key(table, field))
                    issues.push({ ...target, field, reason: "原字段不存在" })
                }
                continue
            }
            const problem = bindingProblem(document, item, sources)
            if (problem) issues.push({ ...target, reason: problem })
            else if (schema.catalog?.changed.includes(table)) issues.push({ ...target, reason: "表结构发生变化，现有绑定有效，请核对业务含义。" })
        }
    }
    const choices = new Map(accessible.map(t => [t.name, t.columns.filter(c => !occupied.get(t.name)?.has(c.name)).map(c => c.name)]))
    for (const issue of issues) {
        if (!issue.field) continue
        const options = blocked.has(key(issue.table, issue.field)) ? [] : choices.get(issue.table) ?? []
        if (options.length) issue.choices = options
        else issue.reason = "原字段已失效，无可直接替换的授权字段或涉及复杂绑定，请手动核对。"
    }
    return issues
}

// A stale permission can block the entire source. Report saved references only,
// never the new schema or a candidate mapping. Repairs still require a full scan.
function blockedBindings(document: WorkspaceDocument, sourceId: string, schema: DatasourceSchema) {
    const issues: Issue[] = []
    const reason = "结构与原权限不匹配，请先核对数据源权限，再重新检查。"
    for (const query of document.queries) {
        if (query.datasourceId !== sourceId) continue
        const names = new Set(schema.tables.find(t => t.name === query.table)?.columns.map(c => c.name))
        for (const item of components(document, query)) {
            const target = { componentId: item.id, title: item.title, table: query.table, reason }
            const missing = schema.warnings.length ? [] : query.fields.filter(name => !names.has(name))
            if (!missing.length) issues.push(target)
            for (const field of missing) issues.push({ ...target, field })
        }
    }
    return issues
}

export function inspectFields(document: WorkspaceDocument, sourceId: string, schema: DatasourceSchema, engine: DatasourceEngine) {
    const ranked = new Map<string, string[]>()
    let issues
    try {
        issues = scanFields(document, sourceId, schema, engine)
    } catch (error) {
        if (error instanceof ServiceError && error.code === "forbidden") return blockedBindings(document, sourceId, schema)
        throw error
    }
    for (const issue of issues) {
        if (!issue.field || !issue.choices) continue
        const id = key(issue.table, issue.field)
        if (!ranked.has(id)) ranked.set(id, suggestions(issue.field, issue.choices))
        issue.choices = ranked.get(id)
    }
    return issues
}

function reject(): never {
    throw new ServiceError("invalid_input", "字段映射已失效或不适用于当前组件，请重新检查工作台依赖。")
}

function checkedMappings(issues: Issue[], mappings: Mapping[]) {
    const selected = new Map<string, string>()
    const targets = new Set<string>()
    for (const { table, from, to } of mappings) {
        const matching = issues.filter(i => i.table === table && i.field === from)
        if (!matching.length || matching.some(i => !i.choices?.includes(to)) ||
            selected.has(key(table, from)) || targets.has(key(table, to))) reject()
        selected.set(key(table, from), to)
        targets.add(key(table, to))
    }
    return selected
}

export function mapFields(original: WorkspaceDocument, sourceId: string, schema: DatasourceSchema, engine: DatasourceEngine, mappings: Mapping[]) {
    const issues = scanFields(original, sourceId, schema, engine)
    const selected = checkedMappings(issues, mappings)
    const changes: SourceRepairResult["changes"] = []
    const document = structuredClone(original)
    for (const query of document.queries.filter(q => q.datasourceId === sourceId)) {
        const items = components(document, query)
        const { table } = query
        const applied = new Map<string, string>()
        for (const item of items) {
            for (const issue of issues.filter(i => i.componentId === item.id)) {
                const from = issue.field
                const to = from && selected.get(key(table, from))
                if (!from || !to) continue
                changes.push({ componentId: item.id, title: item.title, table, from, to })
                applied.set(from, to)
            }
        }
        if (!applied.size) continue
        if (!automaticRepair(document, query, items, engine)) reject()
        const rename = (field: string) => applied.get(field) ?? field
        visitQueryFields(query, rename)
        query.sql = projectionSql(query, engine)
        for (const item of items) visitDisplayFields(item, rename)
    }
    const parsed = workspaceDocumentSchema.safeParse(document)
    if (!changes.length || !parsed.success) reject()
    return { document: parsed.data, changes }
}
