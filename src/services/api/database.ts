import {
    insertReviewSchema, insertReviewResultSchema, type ReconcileInsert,
    databasePreviewSchema, databaseStatusSchema, grantResultSchema, statementResultSchema,
    type DatabaseApproval, type DatabasePreview, type DatabaseInput, type GrantInput, type SqlInput,
} from "@shared/schemas/database"
import type { WorkspaceQuery } from "@shared/schemas/workspace"
import { workspaceQueryResultSchema } from "@shared/schemas/workspace-results"
import { api, ApiError } from "./http"

const message = "数据库操作响应无法识别，请核对执行状态。"
const status = { schema: databaseStatusSchema, message }
const permission = { schema: grantResultSchema, message }

export const databaseApi = {
    inspect: (body: SqlInput) => api("/database/inspect", { method: "POST", body, response: { schema: statementResultSchema, message } }),
    read: (query: WorkspaceQuery) => api("/workspaces/preview", {
        method: "POST", body: { ...query, limit: 10, offset: 0 }, response: { schema: workspaceQueryResultSchema, message },
    }),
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
