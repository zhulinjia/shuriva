import { WORKSPACE_DOCUMENT_VERSION } from "../../../shared/schemas/workspace.js"
import { proposalParameters } from "../schemas/proposal-parameters.js"
import { proposalSchema, workspaceDescriptionSchema } from "../schemas/workspace-tool-input.js"
import type { WorkspaceToolDefinition } from "./types.js"

export const describeWorkspace = {
    name: "describe_workspace",
    provides: "workspace",
    description: "了解工作台内当前可见的组件及绑定。选表后只返回该表的组件，空列表仍可追加新内容。筛选值已遮蔽，不含业务记录。",
    inputSchema: workspaceDescriptionSchema,
    execute(_, { describeWorkspace }) {
        if (!describeWorkspace) return { ok: false, code: "scope_restricted", message: "没有可查看的工作台。" }
        return { ok: true, data: describeWorkspace() }
    },
} satisfies WorkspaceToolDefinition<"describe_workspace", typeof workspaceDescriptionSchema, unknown>

export const proposeWorkspace = {
    name: "propose_workspace",
    description: `创建包含图表、多组件或交互的工作台，或修改已有工作台。create 新建、replace 完整替换，两者的 candidate.version 必须为 ${WORKSPACE_DOCUMENT_VERSION}。operations 为已有页面提交增量，count 仅编辑选中计数卡。新建只读页面可省略标题和组件 ID，只有一个查询时可省略组件的 queryId。每个查询须有输出字段和组件引用，仅供普通计数卡使用的投影可由服务端补齐。同源关联和操作绑定须先核实能力及字段。只读接口使用来源、接口标识 table 和已核实的输出字段，绑定由服务端补齐。沿用已有输出时复用查询。时间轴图表用 time.range，用户明确指定分组粒度时才填 time.unit。其他数据组件用 period 绑定源表日期和时间范围。同一口径的多个时段共用查询，每张卡设置一个时段。数据库独立新增使用专属普通查询，table.form.standalone 取 form（直接录入）或 button（点击录入），operations 仅 insert，写入须用户逐次确认。统计字段按分组键和聚合别名绑定。查询结果用 live。遵守 editPlan，remainingOperationsOnly 仅补齐剩余部分。insertion 只追加新查询及组件，placement 取 start 或 end。repair 只修正反馈项，保持原模式与目标。`,
    inputSchema: proposalSchema,
    // Preserved document bindings and owner-compiled details are never generic proposal inputs.
    rawInput: { omitOptional: ["subview", "api"] },
    parametersForStep({ target, evidence, repairMode }) {
        const { operations, replacement, count, initial, editing } = proposalParameters
        const creation = evidence.has("apiAction") ? proposalParameters.withApiActions : proposalParameters.creation
        if (repairMode === "operations") return operations
        if (repairMode === "create") return creation
        if (repairMode === "replace") return replacement
        if (target === "count" || repairMode === "count") return count
        if (!evidence.size) return initial[target]
        if (target === "new") return creation
        if (target === "insert") return operations
        return editing
    },
    execute(input, { propose }) {
        if (!propose) return { ok: false, code: "scope_restricted", message: "没有可用的工作台数据源。" }
        const issues = propose(input)
        if (issues.length) return { ok: false, code: "invalid_draft", message: "候选校验未通过。", issues }
        return { ok: true, data: { accepted: true, mode: input.mode === "create" ? "create" : "edit",
            ...(input.mode === "create" && { delivery: "新工作台已通过校验。用 draft 引用本结果完成交付，无需询问是否查看或保存。若还需要解释，可在 draft 前另附有依据的 text。" }) } }
    },
} satisfies WorkspaceToolDefinition<"propose_workspace", typeof proposalSchema, unknown>
