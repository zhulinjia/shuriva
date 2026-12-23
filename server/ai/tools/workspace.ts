import { WORKSPACE_DOCUMENT_VERSION } from "../../../shared/schemas/workspace.js"
import { additionParameters, proposalParameters, updateParameters } from "../schemas/proposal-parameters.js"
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
    description: `create 新建复杂页面，replace 整页替换，candidate.version 必须为 ${WORKSPACE_DOCUMENT_VERSION}。operations 增量编辑，count 仅改选中计数卡。只读新建可省略标题、组件 ID 和单查询的 queryId。查询须被组件引用并提供输出，只读新建纯计数可省略投影。同源关联、操作和接口先核实能力与字段，接口 table 填接口标识，服务端补绑定。复用已有查询。记录总数用 count 卡绑定普通明细查询，不加 aggregates。metric 绑定聚合别名，新增卡片仅在唯一聚合时可省略 field。时间轴用 time.range，明确粒度才填 time.unit，其余组件用 period 绑定日期字段和范围。数据库独立新增用专属普通查询，table.form.standalone 取 form 或 button，operations 仅 insert，逐次人工确认。查询结果用 live。遵守 editPlan，remainingOperationsOnly 只补余项，insertion 只追加新查询及组件，placement 取 start 或 end。repair 保持模式和目标。`,
    inputSchema: proposalSchema,
    // Preserved document bindings and owner-compiled details are never generic proposal inputs.
    rawInput: { omitOptional: ["subview", "api"], compact: true, controlIntents: true, inferMetricField: true },
    parametersForStep({ target, evidence, repairMode, editPlan }) {
        const { operations, replacement, count, initial, editing } = proposalParameters
        const creation = evidence.has("apiAction") ? proposalParameters.withApiActions : proposalParameters.creation
        if (target === "edit" && editPlan && (repairMode === "operations" || (!repairMode && evidence.size))) {
            const focused = additionParameters(editPlan) ?? updateParameters(editPlan)
            if (focused) return focused
        }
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
