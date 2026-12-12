import type { z } from "zod"
import { countEditSchema } from "../schemas/model-output.js"
import { validateCountEditInputSchema } from "../schemas/workspace-tool-input.js"
import type { ModelOutputContract, WorkspaceToolDefinition } from "./types.js"

export const submitCountEdit = {
    name: "submit_count_edit",
    tool: {
        description: "仅提交当前选中计数卡需要变更的属性。省略的属性保留，filters 指定该卡修改后的全部专属条件。",
        inputSchema: countEditSchema,
    },
} satisfies ModelOutputContract<"submit_count_edit", z.output<typeof countEditSchema>>

export const validateCountEdit = {
    name: "validate_count_edit",
    description: "预检选中计数卡的候选属性变更、筛选和数据绑定。",
    inputSchema: validateCountEditInputSchema,
    execute({ changes }, { validate }) {
        const issues = validate(changes)
        if (issues.length) return { ok: false, code: "invalid_draft", message: "请修正选中卡片的变更。", issues }
        return { ok: true, data: { valid: true } }
    },
} satisfies WorkspaceToolDefinition<"validate_count_edit", typeof validateCountEditInputSchema, unknown>
