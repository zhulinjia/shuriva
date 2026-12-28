import { aiFieldSelection } from "@shared/datasource-metadata"
import type { ApiActionBinding } from "@shared/schemas/api-action"
import type { DatasourceSchema } from "@shared/schemas/datasource-metadata"
import type { WorkspaceQuery } from "@shared/schemas/workspace"
import type { ActionEditor } from "./launcher"

type Change = {
    id: string; key: string; title: string; note: string; revision?: string
    query?: WorkspaceQuery; action?: ApiActionBinding
}

// Approval is scoped to an exact binding and revision. Save still validates the complete document on the server.
export function reviewBindings(document: ActionEditor["document"], actions: ApiActionBinding[],
    schema: (id: string) => DatasourceSchema | undefined): Change[] {
    const changes: Change[] = []
    for (const query of document?.queries ?? []) {
        if (!query.api) continue
        const id = query.datasourceId
        const metadata = schema(id)
        const table = metadata?.tables.find(t => t.name === query.table)
        if (table?.api?.revision === query.api.revision) continue
        const missing = query.fields.filter(f => !table?.columns.some(c => c.name === f))
        const allowed = metadata && aiFieldSelection(metadata.preferences.access, metadata.tables)
        const restricted = !!allowed && query.fields.some(f => !allowed(query.table, f))
        const revision = missing.length || restricted ? undefined : table?.api?.revision
        const titles = document?.components.flatMap(c => c.type !== "placeholder" && c.queryId === query.id ? [c.title] : [])
        changes.push({ id, query, key: JSON.stringify(["read", id, query.id, revision]), revision,
            title: "查询 " + query.table + " · " + titles?.join("、"),
            note: !table?.api ? "查询暂不可用，请检查接口是否启用。" : missing.length ? "缺少字段 " + missing.join("、") :
                restricted ? "部分字段不在 AI 授权范围内，无法按原字段重新绑定。" :
                (table.api.automatic ? "允许自动读取" : "手动读取") + " · " + query.fields.join("、") })
    }
    for (const action of actions) {
        const id = action.datasourceId
        const op = schema(id)?.apiActions?.find(item => item.operationId === action.operationId)
        if (op?.revision === action.revision) continue
        changes.push({ id, action, key: JSON.stringify(["write", id, action.id, op?.revision]), revision: op?.revision,
            title: "操作 " + action.operationId, note: op ? [op.name, op.description].filter(Boolean).join(" · ") :
                "操作暂不可用，请检查数据源或从已选操作中移除。" })
    }
    return changes
}
