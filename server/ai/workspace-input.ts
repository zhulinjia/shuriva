import type { z } from "zod"
import { concreteEdits } from "../workspaces/editing/schemas/edit-commands.js"
import { ownedOperation, ownedOperations, ownedPatch, protectedChanges } from "./schemas/owned-operations.js"
import { checkInput, materializeRequest, workspaceRequest } from "./schemas/workspace-request.js"
import { parseToolInput, rejectedInput } from "./validation-feedback.js"
import type { Call, Turn } from "./turn-state.js"

function invalid(tool: string, reason: string, ...path: (string | number)[]): never {
    throw rejectedInput([{ tool, stage: "contract", code: "invalid_input", reason, path }])
}

function parse<S extends z.ZodType>(schema: S, value: unknown, tool: string, prefix: (string | number)[] = []) {
    const parsed = parseToolInput(schema, value)
    if (!parsed.success) throw rejectedInput(parsed.validation.map(issue => ({ ...issue, tool, path: [...prefix, ...issue.path] })))
    return parsed.data
}

function commandFor(item: Record<string, unknown>, index: number, tool: string) {
    const path = ["operations", index]
    if (item.type === "component.update" && item.changes && typeof item.changes === "object" &&
        Object.keys(item.changes).some(key => Object.hasOwn(protectedChanges, key))) {
        const { componentId: targetId, changes } = parse(ownedPatch, item, tool, path)
        if (changes.rowEdit !== undefined) return { kind: "rowEdit", targetId, enabled: changes.rowEdit }
        if (changes.rowDetail) return { kind: "addRowDetail", targetId, ...changes.rowDetail }
        return { kind: "subview", targetId, ...(changes.drilldown ?? { remove: true }) }
    }
    if (!ownedOperations.some(entry => item.type === entry.shape.type.value)) return
    const command = parse(ownedOperation, item, tool, path)
    if (command.type === "fields.label") {
        const { type: _type, ...settings } = command
        return { kind: "labelFields", ...settings }
    }
    const { type, componentId: targetId, ...settings } = command
    switch (type) {
        case "component.copy": return { kind: "copy", targetId }
        case "component.derive": return { kind: "addView", targetId, ...settings }
        case "action.remove": return { kind: "removeAction", targetId, ...settings }
        case "columns.label": return { kind: "tableColumns", targetId, ...settings }
    }
}

// The submission is still public here. Do not default a model-supplied invalid value,
// use a private child as a target or promote a check to an executable operation.
export function workspaceInput(turn: Turn, call: Call): Call {
    const { tool, args } = call
    if (tool !== "propose_workspace" && tool !== "check_workspace") return call
    const checking = tool === "check_workspace"
    const input = parse(checking ? checkInput : workspaceRequest, args, tool)
    const modes = turn.tools.workspaceModes
    const count = modes.includes("count")
    const result = materializeRequest(input, count ? turn.targetId : undefined)
    if (!result.args) invalid(tool, result.error)
    const normalized = { ...call, args: result.args }
    if (!input.operations || count) return normalized
    const indexed = input.operations.map((item, index) => commandFor(item, index, tool))
    const commands = indexed.filter(item => !!item)
    if (!commands.length) return normalized
    if (commands.length < input.operations.length && commands.every(c => c.kind === "addRowDetail") &&
        modes.includes("operations") && !turn.targetId && turn.planning && !checking && !turn.checkpoint && !("stage" in result.args)) {
        // Resolve only the authorized owner and key. Submit all operations in
        // their original order to the same atomic document validator.
        const operations = input.operations.flatMap((item, index) => {
            const action = indexed[index]
            if (!action) return [item]
            const edits = parse(concreteEdits, { actions: [action] }, tool)
            const detail = turn.candidates.compileEdits(edits)
            if (detail?.kind === "unchanged") return []
            if (detail?.kind !== "call" || !("candidate" in detail.args) || !("operations" in detail.args.candidate))
                invalid(tool, detail?.kind === "question" ? detail.text : "行详情无法绑定到当前记录。", "operations", index)
            return detail.args.candidate.operations
        })
        return { ...normalized, args: { ...result.args, candidate: { ...result.args.candidate, operations } } }
    }
    if (!modes.includes("operations") || !turn.planning || turn.checkpoint ||
        checking || input.placement || "stage" in result.args || "followUp" in result.args ||
        "taskProgress" in result.args || "pendingTransforms" in result.args || commands.length !== input.operations.length)
        invalid(tool, "所属明细、复制、命名和受保护入口需直接提交独立操作，不能和普通修改、分段或静态检查混用。", "operations")
    const edits = parse(concreteEdits, { actions: commands }, tool)
    if (commands.length > 1 && !commands.every(op => op.kind === "addView" || op.kind === "copy") &&
        !commands.every(op => op.kind === "tableColumns" || op.kind === "subview"))
        invalid(tool, "这些操作不能在同一修改内安全合并。未执行任何修改。", "operations")
    return { ...normalized, edits }
}
