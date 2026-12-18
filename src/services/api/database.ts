import {
    insertReviewSchema, insertReviewResultSchema, type ReconcileInsert,
    databasePreviewSchema, databaseStatusSchema, grantResultSchema, statementResultSchema,
    type DatabaseApproval, type DatabasePreview, type DatabaseInput, type GrantInput, type SqlInput,
} from "@shared/schemas/database"
import type { WorkspaceQuery } from "@shared/schemas/workspace"
import { databaseHistorySchema } from "@shared/schemas/database-history"
import { readWorkspaceRows } from "./workspaces"
import { api, ApiError } from "./http"

const message = "数据库操作响应无法识别，请核对执行状态。"
const status = { schema: databaseStatusSchema, message }
const permission = { schema: grantResultSchema, message }

export const databaseApi = {
    history: (id: string, signal: AbortSignal) => api("/workspaces/" + encodeURIComponent(id) + "/database-history", {
        signal, response: { schema: databaseHistorySchema, message: "无法读取数据库操作记录。" },
    }),
    inspect: (body: SqlInput) => api("/database/inspect", { method: "POST", body, response: { schema: statementResultSchema, message } }),
    read(query: WorkspaceQuery) {
        const title = "SQL 预览"
        const table = { id: "preview", title, type: "table" as const, queryId: query.id }
        return readWorkspaceRows({
            scope: { kind: "draft" },
            document: { version: 2, title, description: "", components: [table], queries: [{ ...query, limit: 10, offset: 0 }] },
        }, table.id, {})
    },
    grant: (body: Pick<GrantInput, "datasourceId" | "table">) => api("/database/grant", { method: "POST", body, response: permission }),
    authorize: (body: GrantInput) => api("/database/authorize", { method: "POST", body, response: permission }),
    async prepare(body: DatabaseInput) {
        try {
            return await api("/database/prepare", { method: "POST", body, response: { schema: databasePreviewSchema, message } })
        } catch (error) {
            if (!(error instanceof ApiError) || error.status !== 409 || error.code !== "insert_unresolved") throw error
            const review = await api("/database/insert-review", { method: "POST", body, response: { schema: insertReviewSchema, message } })
            return { review, input: body }
        }
    },
    reconcile: (body: ReconcileInsert) => api("/database/reconcile", {
        method: "POST", body, response: { schema: insertReviewResultSchema, message },
    }),
    execute: (body: DatabaseApproval) => api("/database/execute", { method: "POST", body, response: status }),
    status: (executionId: string) => api("/database/status", { method: "POST", body: { executionId }, response: status }),
    cancel: ({ executionId, token }: DatabasePreview) => api("/database/cancel", { method: "POST", body: { executionId, token }, response: status }),
}
