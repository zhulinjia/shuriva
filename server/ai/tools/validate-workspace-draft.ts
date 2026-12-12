import { validateDraftInputSchema } from "../schemas/workspace-tool-input.js"
import type { WorkspaceToolDefinition } from "./types.js"

export const validateWorkspaceDraft = {
    name: "validate_workspace_draft",
    description: "预检候选工作台的结构、引用、数据范围和绑定。返回是否有效与修正提示，不执行查询或保存。",
    inputSchema: validateDraftInputSchema,
    execute({ document }, { validate }) {
        const issues = validate(document)
        if (issues.length) return { ok: false, code: "invalid_draft", message: "请修正草稿中的问题。", issues }
        return { ok: true, data: { valid: true } }
    },
} satisfies WorkspaceToolDefinition<"validate_workspace_draft", typeof validateDraftInputSchema, unknown>
