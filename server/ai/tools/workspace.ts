import { workspaceContract } from "../schemas/proposal-parameters.js"
import { proposalSchema, workspaceDescriptionSchema } from "../schemas/workspace-tool-input.js"
import type { WorkspaceToolDefinition } from "./types.js"
import { bindingIssue } from "./diagnostic.js"
import { fitBindingFeedback } from "../binding-feedback.js"

export const describeWorkspace = {
    name: "describe_workspace",
    description: "空对象查可见组件和绑定。传 layoutNodeId 按节点读布局，可按 nextCursor 续读。传 queryId 读授权 SQL 和参数，或传 catalog 按组件、字段和 nextCursor 查本轮目标引用。",
    inputSchema: workspaceDescriptionSchema,
    execute(input, { describeWorkspace, workspaceTargets, remainingBytes }) {
        if (!describeWorkspace) return { ok: false, code: "scope_restricted", message: "没有可查看的工作台。" }
        if (input.catalog) return workspaceTargets?.page(input, remainingBytes) ??
            bindingIssue(["catalog"], "当前范围没有此目标目录。请核对可用能力。", "binding", true)
        const { queryId } = input
        const data = describeWorkspace(queryId, remainingBytes, input.layoutNodeId, input.cursor)
        if (input.layoutNodeId && !data) return bindingIssue(["layoutNodeId"], "请使用当前范围内的布局节点标识。", "binding", true)
        if (queryId && (!data || typeof data === "object" && "queries" in data && Array.isArray(data.queries) && !data.queries.length)) {
            return bindingIssue(["queryId"], data && typeof data === "object" && "message" in data
                ? "该查询定义超出单次工具输出预算。请保留原查询或缩小操作范围。"
                : "该查询不在当前可见范围。请省略 queryId 读取工作台目录，再按目录中的查询 ID 选择。", "unknown_query")
        }
        return { ok: true, data }
    },
} satisfies WorkspaceToolDefinition<"describe_workspace", typeof workspaceDescriptionSchema, unknown>

export const proposeWorkspace = {
    name: "propose_workspace",
    description: "提交工作台方案。",
    inputSchema: proposalSchema,
    // Preserved document bindings and owner-compiled details are never generic proposal inputs.
    rawInput: "compact",
    forStep: workspaceContract,
    execute(input, { propose, remainingBytes }) {
        if (!propose) return { ok: false, code: "scope_restricted", message: "没有可用的工作台数据源。" }
        const issues = propose(input)
        if (issues.length) {
            const failure = { ok: false, code: "invalid_draft", message: "候选校验未通过。", issues: [] } as const
            const room = remainingBytes === undefined ? undefined : remainingBytes - Buffer.byteLength(JSON.stringify(failure)) + 2
            return { ...failure, issues: fitBindingFeedback(issues, room) }
        }
        return { ok: true, data: { accepted: true, mode: input.mode === "create" ? "create" : "edit",
            ...(input.followUp && { delivery: "用 draft 引用本结果，并附解释或问题。" }) } }
    },
} satisfies WorkspaceToolDefinition<"propose_workspace", typeof proposalSchema, unknown>
