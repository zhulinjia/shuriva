import type { TraceEvent } from "../../shared/schemas/assistant-trace.js"
import type { Call, Turn } from "./turn-state.js"
import type { CandidateBlock } from "./candidate-validation.js"
import { allOrNothingSchema, type Delivery } from "./schemas/delivery.js"
import { proposalSchema } from "./schemas/workspace-tool-input.js"
import { exploringGoal, goalConflict, isWorkspaceGoal } from "./tool-policy.js"
import { rejectedInput } from "./validation-feedback.js"

// Only actual operations narrow a turn. Reading, planning a layout and
// checking a candidate never require a second description of the document.
function destination({ tool, args }: Call): Delivery["goal"] | undefined {
    if (tool === "propose_sql") {
        const value = args.destination
        if (value === "mutation" || value === "query") return value
    }
    if (tool === "propose_workspace" && proposalSchema.shape.mode.safeParse(args.mode).success)
        return args.mode === "create" ? "create" : "edit"
    if (tool === "plan_transform") return "edit"
    if (tool === "inspect_field" && args.correction && typeof args.correction === "object" &&
        "scope" in args.correction && args.correction.scope === "source") return "dictionary"
}

export function prepareOperation(turn: Turn, call: Call, callIndex?: number): Call {
    const { tool, args } = call
    const legacy = ["delivery", "targets"].find(key => Object.hasOwn(args, key))
    if (legacy) throw rejectedInput([{ code: "unrecognized_keys", path: [legacy], tool, callIndex,
        stage: "contract", reason: "工具只接受本次提供的参数。请移除额外的验收声明。" }])
    if (tool === "propose_workspace" || tool === "check_workspace") {
        const modes = turn.tools?.workspaceModes
        if (modes?.length && (typeof args.mode !== "string" || !modes.includes(args.mode))) {
            const create = workspaceGoal(turn) ? turn.delivery?.goal === "create" :
                modes.includes("create") && (modes.length === 1 || args.independent === true || turn.context.surface === "create")
            checkWorkspaceMode(turn, args.mode, create, tool)
        }
    }
    const goal = destination(call)
    const atomic = Object.hasOwn(args, "allOrNothing")
    if (atomic && (!isWorkspaceGoal(goal) || !allOrNothingSchema.safeParse(args.allOrNothing).success))
        throw rejectedInput([{ code: "invalid_input", path: ["allOrNothing"], tool, callIndex,
            stage: "contract", reason: "allOrNothing 仅可在用户要求整份工作台交付时填 true。" }])
    const previous = turn.delivery?.goal
    // A plan can be revised or followed by a standalone read. Only an actual
    // operation or a user constraint narrows the authorized destinations.
    if (goal && (!previous || previous === goal || canReviseDelivery(turn) && isWorkspaceGoal(goal))) {
        const whole = atomic || turn.delivery?.allOrNothing || turn.resumed?.allOrNothing ||
            turn.context.taskConstraints?.goal === goal
        turn.delivery = { goal, ...(whole && { allOrNothing: true }) }
        if (previous !== goal) turn.options.record?.({ kind: "decision", reason: "destination", goal })
    }
    checkDestination(turn, call)
    if (!atomic) return call
    const { allOrNothing: _atomic, ...input } = args
    return { ...call, args: input }
}

export function recordDraftGoal(turn: Turn, draft: CandidateBlock) {
    if (turn.delivery && draft.mode !== turn.delivery.goal) throw rejectedInput([{
        code: "destination", path: ["mode"], reason: "本次草稿与实际提交的操作范围不符。",
    }])
    turn.delivery ??= { goal: draft.mode }
}

// Keep the operation scope and its trace atomic with parsing the whole decision.
// Attempts, budgets and private-input protection remain on the original turn.
export function withDeliveryDecision<T>(turn: Turn, parse: (working: Turn) => T): T {
    const events: TraceEvent[] = []
    const working: Turn = { ...turn, options: { ...turn.options, record: event => events.push(event) } }
    const result = parse(working)
    turn.delivery = working.delivery
    turn.deliveryRequired = working.deliveryRequired
    for (const event of events) turn.options.record?.(event)
    return result
}

export function canReviseDelivery(turn: Turn) {
    const goal = turn.delivery?.goal
    return (exploringGoal(goal) || isWorkspaceGoal(goal)) && !turn.checkpoint && !turn.delivery?.allOrNothing &&
        !turn.privateContext && !turn.privateTask && !turn.candidates?.accepted
}

export function workspaceGoal(turn: Turn) {
    return isWorkspaceGoal(turn.delivery?.goal)
}

export function admitSubmission(turn: Turn, call: Call) {
    if (destination(call) || call.tool === "inspect_field") turn.deliveryRequired = true
}

// Only advertise modes common to the accepted goal and the current tool
// contract. A focused edit can have a narrower choice than a full-page edit.
function checkWorkspaceMode(turn: Turn, mode: unknown, create: boolean, tool: string) {
    const known = proposalSchema.shape.mode
    const choices = (turn.tools?.workspaceModes ?? known.options).filter(value => (value === "create") === create)
    if (typeof mode === "string" && choices.includes(mode)) return
    const conflict = known.safeParse(mode).success && (mode === "create") !== create
    const fix = !choices.length ? "本步没有匹配的提交方式，请检查本轮目标并向用户说明冲突。"
        : create ? "用 create 提交完整的新工作台。"
        : choices.length === 1 && choices.includes("count") ? "仅通过 operations 中的 component.update 调整当前计数卡。"
        : "用 operations 数组提交修改。" + (choices.includes("replace") ? "仅整页替换可用 replace。" : "")
    throw rejectedInput([{
        code: conflict ? "destination" : typeof mode === "string" ? "invalid_value" : "invalid_type",
        stage: "contract", path: ["mode"], tool, constraint: { expected: "string", choices },
        reason: (create ? "本轮目标是新建工作台。" : "本轮目标是修改当前工作台。") + fix + "请按当前可用的工作台操作提交。",
    }])
}

export function checkDestination(turn: Turn, { tool, args }: Call) {
    const goal = turn.delivery?.goal
    // The same exploration that can switch to a workspace can inspect its
    // structure without changing the goal or creating an obligation to deliver.
    if (tool === "check_workspace" && exploringGoal(goal) && canReviseDelivery(turn)) return
    const conflict = goalConflict(turn.delivery, tool, args)
    if (conflict === "source") {
        throw rejectedInput([{ code: "destination", path: ["correction", "scope"], tool,
            reason: "来源修改与工作台编辑须分开。工作台任务仅可修改当前草稿。" }])
    }
    if ((tool === "propose_workspace" || tool === "check_workspace") && workspaceGoal(turn))
        return checkWorkspaceMode(turn, args.mode, goal === "create", tool)
    if (conflict) throw rejectedInput([{
        code: "destination", path: ["tool"], tool,
        reason: workspaceGoal(turn)
            ? "本轮目标为工作台。请复用已核实的查询和字段，用 propose_workspace 提交完整组件、控件和展示配置。独立 SQL 不能交付工作台。"
            : "交付类型与本轮目标不符。请依据用户最新要求选择相符的工具。",
    }])
}
