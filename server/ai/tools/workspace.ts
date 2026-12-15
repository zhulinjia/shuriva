import { proposalSchema, workspaceDescriptionSchema } from "../schemas/workspace-tool-input.js"
import type { WorkspaceToolDefinition } from "./types.js"

export const describeWorkspace = {
    name: "describe_workspace",
    description: "了解当前工作台或选中组件及绑定。筛选值已遮蔽，不含业务记录。",
    inputSchema: workspaceDescriptionSchema,
    execute(_, { describeWorkspace }) {
        if (!describeWorkspace) return { ok: false, code: "scope_restricted", message: "没有可查看的工作台。" }
        return { ok: true, data: describeWorkspace() }
    },
} satisfies WorkspaceToolDefinition<"describe_workspace", typeof workspaceDescriptionSchema, unknown>

export const proposeWorkspace = {
    name: "propose_workspace",
    description: "提出绑定查询和组件并校验。查数或继续查数时设 presentation=live，普通设计预览省略。create 新建 v2，replace 用完整文档提交排序、分页或多种组合修改，operations 仅支持单次改名、同一查询添加筛选或 table.columns 列展示（普通明细表可用 appendFields 增加已核实的列），count 仅修改选中计数卡。工具不保存，模型不接收查询行。",
    inputSchema: proposalSchema,
    execute(input, { propose }) {
        if (!propose) return { ok: false, code: "scope_restricted", message: "没有可用的工作台数据源。" }
        const issues = propose(input)
        if (issues.length) return { ok: false, code: "invalid_draft", message: "候选校验未通过。", issues }
        return { ok: true, data: { accepted: true, mode: input.mode === "create" ? "create" : "edit" } }
    },
} satisfies WorkspaceToolDefinition<"propose_workspace", typeof proposalSchema, unknown>
