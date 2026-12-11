import { z } from "zod"
import { installedCountDisplaySchema } from "../../../src/shared/count-displays/registry.js"
import { countSchema } from "../../../src/shared/workspace-schema.js"
import type { ModelOutputContract, WorkspaceDraftIssue, WorkspaceToolDefinition } from "./types.js"

export const countEditSchema = countSchema.pick({ title: true, filters: true }).partial().extend({
    display: installedCountDisplaySchema.nullable().optional().describe("指定展示类型和属性，传 null 恢复普通计数展示。"),
}).refine((edit) => Object.keys(edit).length > 0, { message: "请提供需要变更的属性。" })

export const submitCountEdit = {
    name: "submit_count_edit",
    tool: {
        description: "仅提交当前选中计数卡需要变更的属性。省略的属性保留，filters 指定该卡修改后的全部专属条件。",
        inputSchema: countEditSchema,
    },
} satisfies ModelOutputContract<"submit_count_edit", z.output<typeof countEditSchema>>

export function validateCountEdit(validate: (changes: unknown) => readonly WorkspaceDraftIssue[]) {
    const inputSchema = z.strictObject({ changes: z.looseObject({}) })
    return {
        name: "validate_count_edit",
        description: "预检选中计数卡的候选属性变更、筛选和数据绑定。",
        inputSchema,
        execute({ changes }) {
            const issues = validate(changes)
            if (issues.length) return { ok: false, code: "invalid_draft", message: "请修正选中卡片的变更。", issues }
            return { ok: true, data: { valid: true } }
        },
    } satisfies WorkspaceToolDefinition<"validate_count_edit", typeof inputSchema, unknown>
}
