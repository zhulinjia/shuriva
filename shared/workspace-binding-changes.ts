import type { WorkspaceDocument, WorkspaceQuery } from "./schemas/workspace.js"

// Compare saved values locally. Summaries must never include SQL, parameters or revision tokens.
export function queryBindingChange(before: WorkspaceQuery, after: WorkspaceQuery) {
    if (after.api) {
        if (!before.api) return "改用接口查询"
        if (before.api.revision !== after.api.revision) return "重新绑定了接口查询"
    } else if (after.sql) {
        if (before.sql !== after.sql) return "修改了 SQL 查询"
    } else if (before.api || before.sql) return "改用结构化查询"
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
