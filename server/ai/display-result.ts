import { isDeepStrictEqual } from "node:util"
import { displayChanges } from "../../shared/display-plan/document.js"
import type { WorkspaceDocument } from "../../shared/schemas/workspace.js"
import type { DisplayCondition } from "../../shared/schemas/workspace-blocks/display-plan.js"
import type { EditPlan } from "./schemas/edit-plan.js"
import type { DisplayReferences } from "./display-scope.js"

type Action = Extract<EditPlan["actions"][number], { kind: "displayRule" }>

function withoutPlan(doc: WorkspaceDocument, action: Action) {
    const copy = structuredClone(doc)
    const item = copy.version === 2 && copy.components.find((c) => c.id === action.targetId)
    if (!item || item.type !== "table") return
    const column = item.columns?.find((c) => c.field === action.field)
    if (column) {
        delete column.displayPlan
        if (Object.keys(column).length === 1) item.columns = item.columns?.filter((c) => c !== column)
        if (!item.columns?.length) delete item.columns
    }
    return copy
}

function sameConditions(when: DisplayCondition, action: Action) {
    if (!action.conditions?.length) return false
    const items = "items" in when ? when.items : [when]
    if (items.length !== action.conditions.length || ("items" in when && when.op !== action.join)) return false
    return action.conditions.every(({ operator, value, ignoreCase }, index) => {
        const item = items[index]
        if (!item || "items" in item) return false
        if (item.op === "isEmpty") return operator === "isEmpty" && value === undefined
        if (operator === "emailDomain") {
            return item.op === "text.eq" && item.case === "asciiInsensitive" && item.input.op === "text.afterOnce"
                && item.input.separator === "@" && item.expected === value?.replace(/^@/, "")
        }
        return item.op === "text." + operator && item.input.op === "cell" && item.expected === value
            && (item.case === "asciiInsensitive") === !!ignoreCase
    })
}

// Independently verify exactly one requested edit. A style, format, link or dictionary
// change can never stand in for a display rule, even if it looks similar for one value.
export function matchesDisplayEdit(before: WorkspaceDocument, after: WorkspaceDocument, action: Action, refs: DisplayReferences) {
    const changes = displayChanges(before, after)?.columns
    const target = changes?.[0]
    if (changes?.length !== 1 || !target || target.componentId !== action.targetId || target.field !== action.field ||
        !isDeepStrictEqual(withoutPlan(before, action), withoutPlan(after, action))) return false
    function rules(doc: WorkspaceDocument) {
        const table = doc.version === 2 && doc.components.find((c) => c.id === action.targetId)
        return table && table.type === "table" ? table.columns?.find((c) => c.field === action.field)?.displayPlan?.rules ?? [] : []
    }
    const old = rules(before)
    const next = rules(after)
    if (action.operation === "add") {
        const added = next.at(-1)
        return !!added && next.length === old.length + 1 && isDeepStrictEqual(old, next.slice(0, -1))
            && added.then.value === action.result && sameConditions(added.when, action)
    }
    const id = action.ruleRef && refs.get(action.ruleRef)?.ruleId
    const index = old.findIndex((rule) => rule.id === id)
    if (index < 0) return false
    if (action.operation === "remove") return isDeepStrictEqual(old.filter((r) => r.id !== id), next)
    const changed = next[index]
    return !!changed && changed.id === id && (action.result ?? old[index]?.then.value) === changed.then.value
        && (action.conditions?.length ? sameConditions(changed.when, action) : isDeepStrictEqual(changed.when, old[index]?.when))
        && isDeepStrictEqual(old.map((entry, i) => i === index ? changed : entry), next)
}
