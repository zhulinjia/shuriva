import type { AssistantTurn } from "../../../shared/schemas/assistant-turn.js"
import { maxWorkspaceRules, type RuleProposal, type SavedRule } from "../../../shared/schemas/workspace-memory.js"
import type { GenerationScope } from "../generation-sources.js"
import { taskProgressPageSchema } from "../schemas/task-progress-page.js"
import { suggestRuleSchema } from "../schemas/workspace-memory.js"
import { confirmable, type WorkspaceMemoryService } from "../workspace-memory.js"
import type { RegisteredTool } from "../workspace-tools.js"
import { page } from "./conversation.js"
import { bindingIssue } from "./diagnostic.js"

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
    const proposals: RuleProposal[] = []
    if (memory.full)
        tools.push({
            name: "suggest_workspace_rule",
            description:
                "仅就用户明确要求长期沿用的口径提出建议。一次一条，多条独立规则可逐次调用，由用户分别确认后生效。requirement 必须逐字引用本轮用户原话，不得写入私有值或代码。componentId 或 queryId 限定局部，overrides 指明覆盖的全局规则，replaces 指明更新的规则。",
            inputSchema: suggestRuleSchema,
            execute(args) {
                const { rule, replaces } = suggestRuleSchema.parse(args)
                if (proposals.length >= maxWorkspaceRules || !replaces &&
                    view.rules.length + view.restrictedRules + proposals.filter(p => !p.replaces).length >= maxWorkspaceRules)
                    return bindingIssue(["rule"], `工作台最多保存 ${maxWorkspaceRules} 条规则。请先处理已有规则或明确要更新的规则。`, "invalid_rule")
                if (!input.instruction.includes(rule.requirement))
                    return bindingIssue(["rule", "requirement"], "规则须逐字引用用户本轮明确提出的长期要求。", "invalid_rule")
                if (!confirmable(rule, editor.document, scope))
                    return bindingIssue(["rule"], "仅可建议适用范围明确的公开规则，请核对范围并省略私有内容。", "invalid_rule")
                if (replaces && !rules.some((r) => r.id === replaces))
                    return bindingIssue(["replaces"], "请引用本轮可见且已确认的规则。", "invalid_rule")
                if (rule.overrides && !rules.some((r) => r.id === rule.overrides && !r.componentId && !r.queryId))
                    return bindingIssue(["rule", "overrides"], "请引用本轮可见、已确认的全局规则。", "invalid_rule")
                if (proposals.some(p => (replaces && (p.replaces === replaces || p.rule.overrides === replaces)) ||
                    (rule.overrides && p.replaces === rule.overrides) ||
                    (p.rule.componentId === rule.componentId && p.rule.queryId === rule.queryId &&
                        (p.rule.title === rule.title || p.rule.requirement === rule.requirement ||
                            (rule.overrides && p.rule.overrides === rule.overrides)))))
                    return bindingIssue(["rule"], "本轮已有重复或相互依赖的待确认提案。请只建议独立规则。", "invalid_rule")
                proposals.push({ rule, replaces, memoryRevision: view.memoryRevision, workspaceRevision: view.workspaceRevision })
                return { ok: true, data: { pendingConfirmation: true, proposalCount: proposals.length } }
            },
        })
    return { tools, context, proposals: () => proposals.length ? proposals : undefined }
}
