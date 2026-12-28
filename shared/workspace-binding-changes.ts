import type { WorkspaceDocument, WorkspaceQuery } from "./schemas/workspace.js"

function recordForms(document: WorkspaceDocument) {
    const queries = new Map(document.queries.map(query => [query.id, query]))
    return new Map(document.components.flatMap(component => {
        if (component.type !== "table" || !component.form) return []
        const query = queries.get(component.queryId)
        return [[component.id, { title: component.title, form: component.form, query }] as const]
    }))
}

// Moving or renaming a component is harmless. The same form on a new query may target different records.
export function changedRecordForms(before: WorkspaceDocument, after: WorkspaceDocument) {
    const previous = recordForms(before)
    const current = recordForms(after)
    return [...new Set([...previous.keys(), ...current.keys()])].flatMap(id => {
        const prior = previous.get(id)
        const next = current.get(id)
        const sameQuery = JSON.stringify(prior?.query) === JSON.stringify(next?.query)
        if (sameQuery && JSON.stringify(prior?.form) === JSON.stringify(next?.form)) return []
        return [{ prior, next, sameQuery }]
    })
}

// Compare saved values locally. Summaries must never include SQL, parameters or revision tokens.
export function queryBindingChange(before: WorkspaceQuery, after: WorkspaceQuery) {
    if (after.api) {
        if (!before.api) return "改用接口查询"
        if (before.api.revision !== after.api.revision) return "重新绑定了接口查询"
    } else if (after.sql) {
        if (before.sql !== after.sql) return "修改了 SQL 查询"
        if (JSON.stringify(before.parameters) !== JSON.stringify(after.parameters)) return "修改了 SQL 参数"
    }
}

export function apiActionsChanged(before: WorkspaceDocument, after: WorkspaceDocument) {
    const prior = before.apiActions
    const next = after.apiActions
    if (prior?.length !== next?.length) return true
    return !!prior?.some((item, index) => {
        const action = next?.[index]
        return !action || item.id !== action.id || item.datasourceId !== action.datasourceId ||
            item.operationId !== action.operationId || item.revision !== action.revision
    })
}

export function operationChanges(before: WorkspaceDocument, after: WorkspaceDocument): string[] {
    const changes: string[] = []
    if (apiActionsChanged(before, after)) changes.push("调整接口操作绑定，执行前仍须逐次确认")
    const prior = before.sqlActions
    const next = after.sqlActions
    if (prior?.length !== next?.length || prior?.some((item, index) => {
        const action = next?.[index]
        return !action || item.id !== action.id || item.datasourceId !== action.datasourceId ||
            item.title !== action.title || item.sql !== action.sql
    })) changes.push("修改了数据库操作模板，未执行写入")
    return changes
}
