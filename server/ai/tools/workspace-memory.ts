import type { AssistantTurn } from "../../../shared/schemas/assistant-turn.js"
import type { RuleProposal, SavedRule } from "../../../shared/schemas/workspace-memory.js"
import type { GenerationScope } from "../generation-sources.js"
import { taskProgressPageSchema } from "../schemas/task-progress-page.js"
import { suggestRuleSchema } from "../schemas/workspace-memory.js"
import { confirmable, type WorkspaceMemoryService } from "../workspace-memory.js"
import type { RegisteredTool } from "../workspace-tools.js"
import { page } from "./conversation.js"

type Memory = ReturnType<WorkspaceMemoryService["open"]>

function ruleDirectory(rules: SavedRule[], budget: number) {
    const items: (Omit<SavedRule, "requirement" | "sourceIds" | "status"> & { requirement?: string })[] = []
    let bytes = 128
    for (const { status: _status, sourceIds: _sourceIds, requirement, ...ref } of rules) {
        const full = { ...ref, requirement }
        const size = Buffer.byteLength(JSON.stringify(full)) + 1
        const entry = bytes + size <= budget * 0.75 ? full : ref
        bytes += Buffer.byteLength(JSON.stringify(entry)) + 1
        if (bytes > budget) break
        items.push(entry)
    }
    return { items, total: rules.length, ...(items.length < rules.length && { nextCursor: items.length }) }
}

export function memoryTools(input: AssistantTurn, scope: GenerationScope, memory: Memory | undefined, limit: number) {
    const tools: RegisteredTool[] = []
    const editor = input.editor
    const view = memory?.view
    if (!view || !editor || !memory) return { tools }
    const task = memory.task
    const component = editor.document.components.find((c) => c.id === editor.targetComponentId)
    const focus = new Set(task?.progress.items.flatMap((item) => item.componentIds ?? []))
    if (input.focus?.componentId) focus.add(input.focus.componentId)
    const queries = new Set(editor.document.components.flatMap((c) => (c.type !== "placeholder" && focus.has(c.id) ? [c.queryId] : [])))
    const rules = view.rules.filter(
        (r) =>
            r.status === "confirmed" &&
            (!editor.targetComponentId ||
                (component &&
                    (r.componentId === component.id ||
                        (component.type !== "placeholder" && r.queryId === component.queryId) ||
                        (!r.componentId &&
                            !r.queryId &&
                            editor.document.queries.length === 1 &&
                            r.sourceIds.length === 1 &&
                            memory.singleQuery)))),
    )
    // A local exception remains applicable without exposing a hidden parent's identity.
    for (const rule of rules) if (rule.overrides && !rules.some((parent) => parent.id === rule.overrides)) delete rule.overrides
    const priority = (r: SavedRule) =>
        (r.componentId && focus.has(r.componentId)) || (r.queryId && queries.has(r.queryId)) ? 0 : !r.componentId && !r.queryId ? 1 : 2
    rules.sort((a, b) => priority(a) - priority(b))
    const context = {
        ...(rules.length && { workspaceRules: ruleDirectory(rules, Math.min(6144, limit)) }),
        ...(task && {
            workspaceTask: {
                id: task.id,
                goal: task.goal,
                allOrNothing: task.allOrNothing,
                completed: task.progress.items.filter((i) => i.status === "completed").length,
                total: task.progress.items.length,
                needsReview: task.needsReview,
                missingComponents: task.missingComponents,
            },
        }),
    }
    if (rules.length)
        tools.push({
            name: "read_workspace_rules",
            description: "按目录顺序读取已确认的业务规则全文，cursor 从 0 开始，按 nextCursor 和 nextOffset 续读并拼接 fragment。",
            inputSchema: taskProgressPageSchema,
            execute(input) {
                const { cursor = 0, offset = 0 } = taskProgressPageSchema.parse(input)
                return page(rules.length, cursor, offset, limit, (i) => {
                    const { sourceIds: _ids, status: _status, ...rule } = rules[i]!
                    return rule
                })
            },
        })
    let proposal: RuleProposal | undefined
    if (memory.full)
        tools.push({
            name: "suggest_workspace_rule",
            description:
                "仅就用户明确提出长期沿用的业务口径提出一条待确认建议。requirement 必须逐字引用本轮用户原话，不得写入私有值或代码。componentId 或 queryId 限定局部，overrides 指明覆盖的全局规则，replaces 指明更新的规则。用户确认前不生效。",
            inputSchema: suggestRuleSchema,
            execute(args) {
                const { rule, replaces } = suggestRuleSchema.parse(args)
                if (
                    proposal ||
                    !input.instruction.includes(rule.requirement) ||
                    !confirmable(rule, editor.document, scope) ||
                    (replaces && !rules.some((r) => r.id === replaces)) ||
                    (rule.overrides && !rules.some((r) => r.id === rule.overrides && !r.componentId && !r.queryId))
                )
                    return {
                        ok: false,
                        code: "invalid_input",
                        message: "仅可建议一条来自用户原话且适用范围明确的公开规则，请核对引用和范围。",
                    }
                proposal = { rule, replaces, memoryRevision: view.memoryRevision, workspaceRevision: view.workspaceRevision }
                return { ok: true, data: { pendingConfirmation: true } }
            },
        })
    return { tools, context, proposal: () => proposal }
}
