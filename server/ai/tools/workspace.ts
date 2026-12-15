import { proposalSchema, workspaceDescriptionSchema } from "../schemas/workspace-tool-input.js"
import type { WorkspaceToolDefinition } from "./types.js"

export const describeWorkspace = {
    name: "describe_workspace",
    description: "了解工作台内当前可见的组件及绑定。选表后只返回该表的组件，空列表仍可追加新内容。筛选值已遮蔽，不含业务记录。",
    inputSchema: workspaceDescriptionSchema,
    execute(_, { describeWorkspace }) {
        if (!describeWorkspace) return { ok: false, code: "scope_restricted", message: "没有可查看的工作台。" }
        return { ok: true, data: describeWorkspace() }
    },
} satisfies WorkspaceToolDefinition<"describe_workspace", typeof workspaceDescriptionSchema, unknown>

export const proposeWorkspace = {
    name: "propose_workspace",
    description: "提出绑定查询和组件并校验。查数或继续查数时设 presentation=live，普通设计预览省略。create 新建 v2，在已有工作台上添加统计和图表优先用 operations 组合 query.add 及 component.add、update、move、remove 和 layout.update，存在 insertion 时只新增本批内容，用 candidate.placement=start 或 end，不写 beforeId。其他编辑可按显示顺序指定 beforeId。operations 也支持单独改名、同一查询添加筛选或 table.columns 列展示（普通明细表可用 appendFields 增加已核实的列）。replace 仅用于需要提交完整文档的变更，count 仅修改选中计数卡。工具不保存，模型不接收查询行。",
    inputSchema: proposalSchema,
    execute(input, { propose }) {
        if (!propose) return { ok: false, code: "scope_restricted", message: "没有可用的工作台数据源。" }
        const issues = propose(input)
        if (issues.length) return { ok: false, code: "invalid_draft", message: "候选校验未通过。", issues }
        return { ok: true, data: { accepted: true, mode: input.mode === "create" ? "create" : "edit" } }
    },
} satisfies WorkspaceToolDefinition<"propose_workspace", typeof proposalSchema, unknown>
