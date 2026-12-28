import { isDeepStrictEqual } from "node:util"
import { modelToolSchema } from "../../shared/schemas/assistant-trace.js"
import { deliverySchema, deliveryTargetsSchema, type Delivery } from "./schemas/delivery.js"
import { deliveryTargetSchema } from "./schemas/delivery-target.js"
import { proposalSchema } from "./schemas/workspace-tool-input.js"
import type { Call, Turn } from "./turn-state.js"
import type { CandidateBlock } from "./candidate-validation.js"
import { goalConflict, isWorkspaceGoal } from "./tool-policy.js"
import { isSqlTool } from "./tools/propose-sql.js"
import { parseToolInput, rejectedInput } from "./validation-feedback.js"

export function tasksOf(turn: Turn, delivery: Delivery) {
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

// Targets are turn metadata. They must never enter a component, a stored
// proposal, a SQL parameter or a provider's own execution callback.
export function acceptTargets(turn: Turn, call: Call, callIndex?: number): Call {
    if (call.tool !== "propose_workspace" && call.tool !== "plan_workspace") return call
    const { targets, ...args } = call.args
    if (targets === undefined) {
        // Retain proof obligations across cumulative revisions. A new proposal
        // may rebind an alias, so it must restate any display instructions.
        if (call.tool === "propose_workspace") turn.dictionaryTargets = undefined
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
    turn.targets = parsed.data
    if (call.tool === "propose_workspace") turn.dictionaryTargets = parsed.data.filter(t => t.kind === "dictionary" || t.kind === "color")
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
        const hint = key === "proof" ? "多项工作台需求逐项填 proof，使用成果类型，勿填操作名。"
            : key === "id" ? "每个事项的 id 必须唯一。"
            : "首次调用须声明 delivery.goal 和 requirements。每项填写 requirement，多项工作台需求逐项填 proof。"
        return { ...issue, tool, callIndex, path: ["delivery", ...issue.path], reason: issue.reason + hint }
    }))
}

// The first tool can declare a goal without consuming a separate model call.
// It is deliberately stripped before tool validation, caching and SQL binding.
export function acceptDeclaration(turn: Turn, call: Call, callIndex?: number): Call {
    const { delivery, ...args } = call.args
    if (delivery === undefined) return call
    const declaration = parseDeclaration(call, callIndex)
    if (turn.resumed?.allOrNothing) declaration.allOrNothing = true
    if (turn.resumed && declaration.goal === "edit") {
        const prior = turn.resumed.progress.items
        const tasks = tasksOf(turn, declaration)
        const invalid = tasks.findIndex(item => prior.some(p => p.id === item.id &&
            (p.requirement !== item.requirement || p.status === "paused" || p.status === "cancelled")))
        if (invalid >= 0 || new Set([...prior, ...tasks].map(item => item.id)).size > 40)
            throw rejectedInput([{ code: "invalid_input", path: ["delivery", "requirements", Math.max(invalid, 0)], callIndex,
                reason: "保留原事项的 ID 和需求原文，不得继续暂停或取消的事项。合并后每组最多 40 项，请说明需要另行分组的部分。" }])
    }
    const current = turn.delivery
    if (current && !isDeepStrictEqual(current, declaration)) {
        const path = current.goal === declaration.goal ? ["delivery"] : ["delivery", "goal"]
        throw rejectedInput([{ code: "destination", stage: "contract", path, tool: modelToolSchema.safeParse(call.tool).data, callIndex,
            ...(current.goal !== declaration.goal && { constraint: { choices: [current.goal] } }),
            reason: "本轮已声明目标和需求，后续无需重复声明 delivery。" +
                (workspaceGoal(turn) ? "工作台任务的 replan 只能调整实现步骤，不能更换目标或需求。" : "") +
                "目标不明确时请询问用户。" }])
    }
    if (!current) {
        turn.delivery = declaration
        if (workspaceGoal(turn) || declaration.goal === "dictionary") turn.deliveryRequired = true
        turn.options.record?.({ kind: "decision", reason: "destination", goal: declaration.goal,
            requirements: declaration.requirements.length })
    }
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
    if (draft === turn.checkpoint?.draft) turn.targets = turn.checkpoint.targets
}

export function replanDelivery(turn: Turn) {
    turn.dictionaryTargets = undefined
    if (!turn.checkpoint && !turn.privateContext && !workspaceGoal(turn)) {
        turn.delivery = undefined
        turn.deliveryRequired = undefined
        turn.targets = undefined
    }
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
