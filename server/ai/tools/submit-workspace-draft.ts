import type { z } from "zod"
import { workspaceV1DocumentSchema } from "../../../shared/schemas/workspace.js"
import { workspaceDraftOutputSchema } from "../schemas/model-output.js"
import type { ModelOutputContract } from "./types.js"

export const submitWorkspaceDraft = {
    name: "submit_workspace_draft",
    tool: {
        description: "提交完整的工作台草稿，供服务端校验后预览。只接收草稿，不执行查询或保存工作台。",
        inputSchema: workspaceV1DocumentSchema,
    },
} satisfies ModelOutputContract<"submit_workspace_draft", z.output<typeof workspaceV1DocumentSchema>>

export const submitWorkspaceDraftWithInteractions = {
    ...submitWorkspaceDraft,
    tool: {
        ...submitWorkspaceDraft.tool,
        inputSchema: workspaceDraftOutputSchema,
    },
} satisfies ModelOutputContract<"submit_workspace_draft", z.output<typeof workspaceDraftOutputSchema>>
