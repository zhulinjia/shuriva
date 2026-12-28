import { listApiActionsInputSchema } from "../schemas/workspace-tool-input.js"
import type { WorkspaceToolDefinition } from "./types.js"
import { bindingIssue } from "./diagnostic.js"

export const listApiActions = {
    name: "list_api_actions",
    provides(data) {
        return data && typeof data === "object" && "actions" in data && Array.isArray(data.actions) && data.actions.length
            ? "apiAction" : undefined
    },
    description: "按来源或关键词查看允许放入工作台的 REST 写操作与 GraphQL Mutation。仅发现操作，不发请求。可用 nextCursor 继续。",
    inputSchema: listApiActionsInputSchema,
    execute({ sourceId, search, cursor }, { apiActions = [], recordApiAction }) {
        if (sourceId && !apiActions.some(action => action.ai && action.datasourceId === sourceId)) {
            return bindingIssue(["sourceId"], "请使用本轮提供了操作目录的接口来源。", "source", true)
        }
        const keyword = search?.toLowerCase()
        const available = apiActions.filter(a => a.ai && (!sourceId || a.datasourceId === sourceId) &&
            (!keyword || [a.name, a.operationId, a.description].some(s => s?.toLowerCase().includes(keyword))))
        const end = cursor + 8
        const actions = available.slice(cursor, end).map(({ datasourceId, operationId, revision, name, description, inputs }) => {
            recordApiAction?.(datasourceId, operationId, revision)
            return { datasourceId, operationId, name, description: description?.slice(0, 350),
                inputCount: inputs.length, required: inputs.filter(input => input.required).length }
        })
        return { ok: true, data: { actions, nextCursor: end < available.length ? end : null } }
    },
} satisfies WorkspaceToolDefinition<"list_api_actions", typeof listApiActionsInputSchema, unknown>
