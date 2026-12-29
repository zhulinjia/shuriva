import type { DeliveryFact } from "./delivery-facts.js"
import { isDeepStrictEqual } from "node:util"
import { MAX_TASK_ITEMS } from "../../shared/schemas/task-progress.js"
import { modelToolSchema, type TraceEvent } from "../../shared/schemas/assistant-trace.js"
import { deliverySchema, deliveryTargetsSchema, type Delivery } from "./schemas/delivery.js"
import { deliveryTargetSchema } from "./schemas/delivery-target.js"
import { proposalSchema } from "./schemas/workspace-tool-input.js"
import type { Call, Turn } from "./turn-state.js"
import { isDeliveryTool } from "./turn-reads.js"
import type { CandidateBlock } from "./candidate-validation.js"
import { goalConflict, isWorkspaceGoal } from "./tool-policy.js"
import { isSqlTool } from "./tools/propose-sql.js"
import { parseToolInput, rejectedInput } from "./validation-feedback.js"

export function tasksOf(turn: Pick<Turn, "priorTaskProgress">, delivery: Delivery) {
    const prior = turn.priorTaskProgress?.items ?? []
    const used = new Set(delivery.requirements.map(item => item.id))
    let next = 0
    return delivery.requirements.map(item => {
        let id = item.id ?? prior.find(p => p.requirement === item.requirement && p.id && !used.has(p.id))?.id
        if (!id) {
            do { id = "t" + ++next } while (used.has(id) || prior.some(p => p.id === id))
        }
        used.add(id)
        return { ...item, id }
    })
}

export function deliveryContext(turn: Turn) {
    const { delivery } = turn
    return delivery ? { delivery: { ...delivery, requirements: tasksOf(turn, delivery) }, ...(turn.targets && { targets: turn.targets }) } : {}
}

// For one user outcome a proposal can produce several independently bound
// statistics. Expose all changed roles and leave the semantic decision to review.
export function locateStatisticEffects(turn: Turn, delivery: Delivery, facts: ReadonlyMap<string, DeliveryFact>) {
    if (delivery.requirements.length !== 1 || turn.targets?.some(t => t.check === "transform")) return false
    const changed = [...facts.values()].filter(f => f.effect && (f.effectChanged || f.change === "added"))
    if (!changed.some(f => f.effectChanged || Object.keys(f.effect!).some(k => k !== "aggregate")) &&
        new Set(changed.map(f => f.componentId)).size < 2) return false
    const taskId = tasksOf(turn, delivery)[0]!.id
    const targets = [...turn.targets ?? []]
    for (const { componentId, kind, field, role } of changed) {
        if (!targets.some(t => t.componentId === componentId && t.kind === kind && t.field === field && t.role === role))
            targets.push({ componentId, kind, field, role, taskId })
    }
    const parsed = deliveryTargetsSchema.safeParse(targets)
    if (!parsed.success) return "capacity" as const
    turn.targets = parsed.data
    return true
}

// Targets are turn metadata. They must never enter a component, a stored
// proposal, a SQL parameter or a provider's own execution callback.
export function acceptTargets(turn: Turn, call: Call, callIndex?: number): Call {
    if (call.tool !== "propose_workspace" && call.tool !== "plan_workspace") return call
    const { targets, ...args } = call.args
    if (targets === undefined) {
        return call
    }
    const parsed = parseToolInput(deliveryTargetsSchema, targets)
    if (!parsed.success) throw rejectedInput(parsed.validation.map(issue => {
        const property = issue.path[1]
        const hint = property === "role" || property === "kind" || property === "check" ? deliveryTargetSchema.shape[property].description : undefined
        return { ...issue, tool: call.tool, callIndex, path: ["targets", ...issue.path], reason: issue.reason + (hint ?? "") }
    }))
    const ids = turn.delivery && workspaceGoal(turn) ? tasksOf(turn, turn.delivery).map(t => t.id) : []
    const bad = parsed.data.findIndex(t => !ids.includes(t.taskId))
    if (bad !== -1) throw rejectedInput([{ code: "invalid_reference", stage: "contract", path: ["targets", bad, "taskId"], tool: call.tool, callIndex,
        reason: "目标只能引用本轮已声明的工作台事项 ID。" }])
    // Only a validated checkpoint can establish a proof obligation. Earlier
    // rejected candidates may contain completely wrong controls or fields.
    for (const taskId of new Set(parsed.data.map(t => t.taskId))) {
        const next = parsed.data.filter(t => t.taskId === taskId)
        const controls = next.filter(t => t.kind === "control").length
        const specific = next.some(t => t.kind !== "component" && t.kind !== "control")
        const prior = turn.targetCoverage?.get(taskId)
        if (prior && (prior.controls > controls || prior.specific && !specific)) {
            throw rejectedInput([{ code: "invalid_reference", stage: "contract", path: ["targets"], tool: call.tool, callIndex,
                reason: "保留独立的筛选要求。更换实现时请列出可核实的新目标，不能只引用组件。" }])
        }
    }
    turn.targets = parsed.data
    return { ...call, args }
}

// Declarations may fail on the first provider response or on a later step.
// Share the diagnostic projection and never echo an unregistered tool name.
export function parseDeclaration(call: Pick<Call, "tool" | "args">, callIndex?: number): Delivery {
    const parsed = parseToolInput(deliverySchema, call.args.delivery)
    if (parsed.success) return parsed.data
    const tool = modelToolSchema.safeParse(call.tool).data
    throw rejectedInput(parsed.validation.map(issue => {
        const key = issue.path.at(-1)
        const hint = key === "id" ? "每个事项的 id 必须唯一。"
            : "交付时声明 delivery.goal 和 requirements。事项仅填 id 和 requirement，实际方案在提案 targets 声明。"
        return { ...issue, tool, callIndex, path: ["delivery", ...issue.path], reason: issue.reason + hint }
    }))
}

// Keep the declaration and its trace atomic with parsing the whole decision.
// Attempts, budgets and private-input protection remain on the original turn.
export function withDeliveryDecision<T>(turn: Turn, parse: (working: Turn) => T): T {
    const events: TraceEvent[] = []
    const working: Turn = { ...turn, options: { ...turn.options, record: event => events.push(event) } }
    const result = parse(working)
    turn.delivery = working.delivery
    turn.deliveryRequired = working.deliveryRequired
    turn.targets = working.targets
    for (const event of events) turn.options.record?.(event)
    return result
}

export function canReviseDelivery(turn: Turn) {
    const goal = turn.delivery?.goal
    return (goal === "answer" || goal === "query" || isWorkspaceGoal(goal)) &&
        !turn.checkpoint && !turn.privateContext && !turn.privateTask && !turn.review &&
        !turn.candidates?.accepted && !turn.taskProgress
}

// Changing an exploration into a workspace proposal requires a new explicit
// declaration. No transition can grant a write or a source dictionary edit.
function canChangeGoal(turn: Turn, current: Delivery, next: Delivery) {
    if (current.allOrNothing && !next.allOrNothing) return false
    if (current.goal === next.goal) {
        if (!current.allOrNothing || !isWorkspaceGoal(current.goal)) return true
        const tasks = tasksOf(turn, next)
        return tasksOf(turn, current).every(item => tasks.some(t => t.id === item.id && t.requirement === item.requirement))
    }
    if (current.goal === "answer" && next.goal === "query") return true
    return (current.goal === "answer" || current.goal === "query") && isWorkspaceGoal(next.goal)
}

export function acceptDeclaration(turn: Turn, call: Call, callIndex?: number, revisable = canReviseDelivery(turn)): Call {
    const { delivery, ...args } = call.args
    if (delivery === undefined) return call
    const declaration = parseDeclaration(call, callIndex)
    if (turn.resumed?.allOrNothing || turn.delivery?.allOrNothing && declaration.allOrNothing === undefined)
        declaration.allOrNothing = true
    if (turn.resumed && declaration.goal === "edit") {
        const prior = turn.resumed.progress.items
        const tasks = tasksOf(turn, declaration)
        const invalid = tasks.findIndex(item => prior.some(p => p.id === item.id &&
            (p.requirement !== item.requirement || p.status === "paused" || p.status === "cancelled")))
        if (invalid >= 0 || new Set([...prior, ...tasks].map(item => item.id)).size > MAX_TASK_ITEMS)
            throw rejectedInput([{ code: "invalid_input", path: ["delivery", "requirements", Math.max(invalid, 0)], callIndex,
                reason: `保留原事项的 ID 和需求原文，不得继续暂停或取消的事项。合并后每组最多 ${MAX_TASK_ITEMS} 项，请说明需要另行分组的部分。` }])
    }
    const current = turn.delivery
    if (current && isDeepStrictEqual({ ...current, requirements: tasksOf(turn, current) },
        { ...declaration, requirements: tasksOf(turn, declaration) })) return { ...call, args }
    if (current && (!revisable || !isDeliveryTool(call.tool) || !canChangeGoal(turn, current, declaration))) {
        const path = current.goal === declaration.goal ? ["delivery"] : ["delivery", "goal"]
        throw rejectedInput([{ code: "destination", stage: "contract", path, tool: modelToolSchema.safeParse(call.tool).data, callIndex,
            ...(current.goal !== declaration.goal && { constraint: { choices: [current.goal] } }),
            reason: "请保留已核实的事项和整体验收条件。replan 不能更换目标范围、增加写入权限或改变独立的来源纠正。" }])
    }
    turn.delivery = declaration
    turn.targets = undefined
    if (declaration.goal !== "answer") turn.deliveryRequired = true
    turn.options.record?.({ kind: "decision", reason: "destination", goal: declaration.goal,
        requirements: declaration.requirements.length })
    return { ...call, args }
}

export function workspaceGoal(turn: Turn) {
    return isWorkspaceGoal(turn.delivery?.goal)
}

// An attempted operation still needs a result or a truthful explanation,
// even if its envelope fails before a declaration can be accepted.
export function noteSubmission(turn: Turn, tool: string) {
    if (isSqlTool(tool) || tool === "propose_workspace" || tool === "query_dataset" || tool === "plan_transform")
        turn.deliveryRequired = true
}

export function restoreCheckpointTargets(turn: Turn, draft: CandidateBlock) {
    if (draft === turn.checkpoint?.draft) {
        turn.targets = turn.checkpoint.targets
    }
}

export function replanDelivery(turn: Turn) {
    turn.targets = turn.checkpoint?.targets
}

// Only advertise modes common to the accepted goal and the current tool
// contract. A focused edit can have a narrower choice than a full-page edit.
function checkWorkspaceMode(turn: Turn, mode: unknown, create: boolean) {
    const known = proposalSchema.shape.mode
    const choices = (turn.tools?.workspaceModes ?? known.options).filter(value => (value === "create") === create)
    if (typeof mode === "string" && choices.includes(mode)) return
    const conflict = known.safeParse(mode).success && (mode === "create") !== create
    const fix = !choices.length ? "本步没有匹配的提交方式，请检查本轮目标并向用户说明冲突。"
        : create ? "用 mode=create 提交完整的新工作台。"
        : choices.length === 1 && choices.includes("count") ? "用 mode=count 仅调整当前计数卡。"
        : "用 mode=operations 在 candidate.operations 填写修改。" + (choices.includes("replace") ? "仅整页替换可用 replace。" : "")
    throw rejectedInput([{
        code: conflict ? "destination" : typeof mode === "string" ? "invalid_value" : "invalid_type",
        stage: "contract", path: ["mode"], tool: "propose_workspace", constraint: { expected: "string", choices },
        reason: (create ? "本轮目标是新建工作台。" : "本轮目标是修改当前工作台。") + fix + "不能通过 replan 切换新建与修改。",
    }])
}

export function checkDestination(turn: Turn, { tool, args }: Call) {
    const goal = turn.delivery?.goal
    const conflict = goalConflict(turn.delivery, tool, args)
    if (conflict === "source") {
        throw rejectedInput([{ code: "destination", path: ["correction", "scope"], tool,
            reason: "修改来源须声明独立的 dictionary 目标。工作台任务仅可修改当前草稿。" }])
    }
    if (tool === "propose_workspace" && workspaceGoal(turn)) return checkWorkspaceMode(turn, args.mode, goal === "create")
    if (conflict) throw rejectedInput([{
        code: "destination", path: ["tool"], tool,
        reason: workspaceGoal(turn)
            ? "本轮目标为工作台。请复用已核实的查询和字段，用 propose_workspace 提交完整组件、控件和展示配置。独立 SQL 不能交付工作台。"
            : "交付类型与本轮目标不符。请依据用户最新要求选择相符的工具。",
    }])
}
