import type { openDialogue } from "../dialogue.js"
import type { RegisteredTool } from "../workspace-tools.js"
import type { WorkspaceToolResult } from "./types.js"
import { taskProgressPageSchema } from "../schemas/task-progress-page.js"
import { historyLookupSchema } from "../schemas/workspace-tool-input.js"
import { bindingIssue } from "./diagnostic.js"

const descriptions = {
    search_conversation: "按 search 原文查找当前可见对话。cursor 从 0 起，可用 nextCursor 翻页。",
    read_conversation: "从 cursor 所指轮次起读取当前可见历史，包含未节选的用户原话。按 nextCursor 翻页。",
    get_previous_attempts: "回查尝试、工具状态与失败位置。按 nextCursor 翻页。",
    get_workspace_changes: "回查提案、已核实保存记录和界面报告的操作。草稿和界面提示不证明已保存。",
}

// Offsets refer to one projected, immutable item in this turn, never to the
// underlying transcript or unfiltered task snapshot.
function segment(item: { cursor: number }, offset: number, limit: number, more: boolean) {
    const serialized = JSON.stringify(item)
    if (offset >= serialized.length) return
    let start = offset
    let end = Math.min(serialized.length, offset + limit)
    while (start < end) {
        const middle = Math.ceil((start + end) / 2)
        const bytes = Buffer.byteLength(JSON.stringify(serialized.slice(offset, middle)))
        if (bytes + 160 <= limit) start = middle
        else end = middle - 1
    }
    if (start === offset) return
    const next = start < serialized.length ? { nextCursor: item.cursor, nextOffset: start }
        : more ? { nextCursor: item.cursor + 1 } : {}
    return { items: [{ cursor: item.cursor, offset, fragment: serialized.slice(offset, start) }], ...next }
}

export function page(length: number, cursor: number, offset: number, limit: number,
    projected: (index: number) => object | undefined): WorkspaceToolResult<unknown> {
    const items: object[] = []
    let bytes = 128
    let i = cursor
    for (; i < length && items.length < 12; i++) {
        const value = projected(i)
        if (!value) continue
        const item = { cursor: i, ...value }
        bytes += Buffer.byteLength(JSON.stringify(item)) + 1
        if (bytes > limit || offset) {
            if (items.length) break
            const data = segment(item, offset, limit, i + 1 < length)
            return data ? { ok: true, data } : bindingIssue(["offset"], "片段位置或容量无效，请按上页 nextCursor 和 nextOffset 续读。", "invalid_page")
        }
        items.push(item)
    }
    return { ok: true, data: { items, ...(i < length && { nextCursor: i }) } }
}

export function conversationTools({ messages, context }: ReturnType<typeof openDialogue>, limit: number, paged = false): RegisteredTool[] {
    const tools: RegisteredTool[] = []
    const progress = context.taskProgress
    if (paged && progress) tools.push({
        name: "read_task_progress",
        description: "按原顺序回查上轮可见任务。cursor 从 0 起，按 nextCursor、nextOffset 续读。fragment 为同一项的 JSON 片段。不能作为本轮完成证明。",
        inputSchema: taskProgressPageSchema,
        execute(input) {
            const { cursor = 0, offset = 0 } = taskProgressPageSchema.parse(input)
            return page(progress.items.length, cursor, offset, limit, i => progress.items[i])
        },
    })
    if (!messages.length) return tools
    for (const [name, description] of Object.entries(descriptions)) tools.push({
        name, description: description + " fragment 是本轮 JSON 片段，按 nextCursor、nextOffset 续读后拼接。", inputSchema: historyLookupSchema,
        execute(input) {
            const { search, cursor = 0, offset = 0 } = historyLookupSchema.parse(input)
            return page(messages.length, cursor, offset, limit, i => {
                const { id: _id, ...turn } = messages[i]!
                if (name === "get_previous_attempts" && !(turn.error || turn.failure || turn.blocked || turn.activity?.length)) return
                if (name === "get_workspace_changes" && !(turn.draft || turn.saved || turn.events?.length)) return
                if (search && ![turn.user, turn.assistant].some(t => t?.toLowerCase().includes(search.toLowerCase()))) return
                return turn
            })
        },
    })
    return tools
}
