import { isDeepStrictEqual } from "node:util"
import { proposalCorrectionSchema, submittedReadSchema, submittedStatementSchema, supportsProposalEdit } from "./schemas/proposal-correction.js"
import { proposalSchema } from "./schemas/workspace-tool-input.js"
import { declarations } from "./tools/declarations.js"
import { applyLayoutEdits, layoutCorrections, type LayoutEdit } from "./layout-correction.js"
import { compareProposals } from "./proposal-difference.js"
import { layoutSuggestion } from "./proposal-guidance.js"
import { applyBindingOptions, bindingOptions, type BindingChange } from "./binding-correction.js"
import { componentRenames } from "./component-renames.js"
import type { Call, Turn } from "./turn-state.js"
import { rejectedInput, parseToolInput, type Feedback } from "./validation-feedback.js"

type Path = Feedback["path"]
export const correctionTools = declarations([{
    name: "repair_proposal", inputSchema: proposalCorrectionSchema, rawInput: true,
    description: "用 suggestedRepair 或自选 edits 修正当前 revision，保留未改部分。可选 componentRenames 的 rename_component、bindingOptions 的 apply_binding、editable 的 set（需 value）或 remove（可选属性或标出的 inputs 项）、objects 的 keep_declared、layoutEdits 中的操作。提交后完整校验。",
}])

export function isLocalRepair(decision: unknown) {
    return !!decision && typeof decision === "object" && "tool" in decision && decision.tool === "repair_proposal"
}

function parent(root: unknown, path: Path) {
    let node = root
    for (const key of path.slice(0, -1)) {
        if (!node || typeof node !== "object" || !Object.hasOwn(node, key) ||
            Array.isArray(node) !== (typeof key === "number")) return
        node = Reflect.get(node, key)
    }
    if (node && typeof node === "object" && (Array.isArray(node) ? typeof path.at(-1) === "number" && Object.hasOwn(node, path.at(-1)!) : typeof path.at(-1) === "string")) return node
}

// Compiled metrics, retained queries and runtime values have no model-owned SQL.
export function submittedQuery(original: Call["args"], path: Path) {
    const [root, collection, index, field] = path
    if (path.at(-1) !== "sql") return
    if (path.length > 1 && !(root === "candidate" && typeof index === "number" && (
        collection === "queries" && path.length === 4 ||
        collection === "operations" && field === "query" && path.length === 5))) return
    const query = parent(original, path)
    if (query && Object.hasOwn(query, "sql") && typeof Reflect.get(query, "sql") === "string") return query
}

// Private comparison only. Distinct SQL, query references and affected control
// bindings can change the result. Titles, labels, layout and task reports cannot.
export function rejectedBinding(call: Call, { code, path }: Feedback) {
    if (code !== "control_field" && code !== "control_type" && code !== "control_operator" &&
        code !== "control_query" && code !== "query_input_alias" && code !== "query_input_unavailable") return
    const { candidate } = call.args
    if (!candidate || typeof candidate !== "object") return
    const queries = "queries" in candidate && Array.isArray(candidate.queries) ? candidate.queries :
        "operations" in candidate && Array.isArray(candidate.operations) ? candidate.operations.flatMap(op =>
            op?.type === "query.add" || op?.type === "query.replace" ? [op.query] : []) : []
    const control = path.at(-3) === "controls" || path.at(-3) === "pageFilters"
    const owner = parent(call.args, control ? path.slice(0, -2) : path)
    const queryId = owner && Reflect.get(owner, "queryId")
    const entry = control && parent(call.args, path)
    const op = path[1] === "operations" && parent(call.args, [...path.slice(0, 3), "changes"])
    return { queries: queryId ? queries.filter(q => q?.id === queryId) : queries, queryId,
        componentId: op && Reflect.get(op, "componentId"),
        control: entry && [Reflect.get(entry, "field"), Reflect.get(entry, "operator"), Reflect.get(entry, "ref")] }
}

const locked = new Set(["*", "__proto__", "constructor", "prototype", "mode", "destination", "independent",
    "sourceId", "datasourceId", "tableName", "table", "id", "componentId", "targetId", "queryId", "type", "nodeId", "parentId", "beforeId",
    "apiActions", "actions", "filters", "defaultValue", "rowFrom", "rowsFrom", "script", "subview", "display",
    "rules", "dictionary", "trigger", "operation", "orderBy", "parameters", "inputs"])

// The model may keep a strict object's declared members, never replace the
// object or supply keys to remove. Only the rejected revision knows the rest.
function objectCorrections(call: Call, issues: Feedback[]) {
    if (call.tool !== "propose_workspace") return []
    const objects = []
    for (const { path, code, stage, allowedProperties, unknownCount } of issues) {
        if (stage !== "contract" || code !== "unrecognized_keys" || !allowedProperties?.length || !unknownCount ||
            path[0] !== "candidate" || !supportsProposalEdit(path) || path.some(k => locked.has(String(k)))) continue
        const entry = (path[1] === "components" || path[1] === "operations") && typeof path[2] === "number"
        const layoutNode = path[1] === "layout" && path.length % 2 === 0 &&
            path.slice(2).every((key, i) => i % 2 === 0 ? key === "children" : typeof key === "number")
        if (!entry && !layoutNode) continue
        const owner = parent(call.args, path)
        const name = path.at(-1)!
        if (!owner || !Object.hasOwn(owner, name)) continue
        const node: unknown = Reflect.get(owner, name)
        if (!node || typeof node !== "object" || Array.isArray(node)) continue
        if (Object.keys(node).some(key => locked.has(key) && !allowedProperties.includes(key))) continue
        const retained = allowedProperties.filter(key => Object.hasOwn(node, key))
        if (!retained.length || Object.keys(node).length !== retained.length + unknownCount) continue
        objects.push({ path, retained })
    }
    return objects
}

function editablePaths(call: Call, issues: Feedback[]) {
    const paths = new Map<string, Path>()
    const add = (path: Path) => { if (supportsProposalEdit(path)) paths.set(JSON.stringify(path), path) }
    for (const { path, code, constraint } of issues) {
        if (constraint?.binding && (constraint.binding.kind === "output_field" || constraint.binding.kind === "chart_fields")) continue
        const key = path.at(-1)
        // Only the exact rejected alias indices of a model-owned SQL declaration
        // are removable. Do not unlock the list or any valid physical input.
        if (code === "query_input_alias" && call.tool === "propose_workspace" &&
            typeof key === "number" && path.at(-2) === "inputs" &&
            submittedQuery(call.args, [...path.slice(0, -2), "sql"]) && Array.isArray(parent(call.args, path))) {
            add(path)
            continue
        }
        if (key === undefined || path.some(part => locked.has(String(part))) ||
            code === "unrecognized_keys" || (code === "scope_restricted" && key !== "sql") || code === "invalid_filter") continue
        const node = parent(call.args, path)
        if (!node) continue
        if (typeof key === "number") {
            if (path.at(-2) === "fields") add(path)
            continue
        }
        const value = Reflect.get(node, key)
        if (key === "pageFilters" && constraint?.pageFilter?.kind === "dependent" && Array.isArray(value)) {
            add(path)
            continue
        }
        if (key === "sql") {
            if (!submittedQuery(call.args, path)) continue
            add(path)
            add([...path.slice(0, -1), "parameters"])
            continue
        }
        if (key === "version" && value !== undefined) continue
        if (key === "field") {
            const control = path.includes("controls") || path.includes("pageFilters")
            if (control ? code !== "control_field" : value !== undefined) continue
        }
        // A diagnostic on a container does not authorize replacing the subtree.
        if (["candidate", "queries", "operations", "components", "query", "component", "changes", "controls", "pageFilters", "children", "layout"].includes(key)) continue
        if (value && typeof value === "object" && key !== "fields") continue
        add(path)
    }
    return [...paths.values()]
}

function submitted({ tool, args }: Call) {
    // Rejection can precede input validation, and diagnostics are capped.
    // Only the private revision keeps the proposed input list for patches.
    if (tool === "validate_query" || tool === "propose_sql") return submittedStatementSchema.safeParse(args).data
    const { candidate } = args
    if (tool !== "propose_workspace" || !candidate || typeof candidate !== "object") return
    const mode = proposalSchema.shape.mode.safeParse(args.mode).data
    const definition = (raw: unknown) => submittedReadSchema.safeParse(raw).data
    if ((mode === "create" || mode === "replace") && "queries" in candidate && Array.isArray(candidate.queries)) {
        return { mode, candidate: { queries: candidate.queries.map(definition) } }
    }
    if (mode === "operations" && "operations" in candidate && Array.isArray(candidate.operations)) {
        return { mode, candidate: { operations: candidate.operations.map(op =>
            op && (op.type === "query.replace" || op.type === "query.add") ? { type: op.type, query: definition(op.query) } : undefined) } }
    }
}

// Per turn, exactly one active model submission. A revision survives metadata reads
// and invalid repair envelopes. Only a fresh rejection advances its version.
export class ProposalStore {
    #revision = 0
    #reviewed = 0
    #active?: { original: Call; validation: Feedback[]; editable: Path[]; objects: ReturnType<typeof objectCorrections>
        layout: ReturnType<typeof layoutCorrections>; difference: ReturnType<typeof compareProposals>
        suggestion?: ReturnType<typeof layoutSuggestion>
        bindings: ReturnType<typeof bindingOptions>
        pathsOnly: boolean; revision: number; pages: Map<string, "available" | "seen"> } & ReturnType<typeof componentRenames>

    get active() { return this.#active }
    clear() {
        this.#active = undefined
    }

    // Keep local repair available during recovery without putting an abandoned
    // document or its queries back into the prompt after a change of strategy.
    reject(call: Call, validation: Feedback[], pathsOnly = false, publicStep = true, turn?: Turn) {
        this.#revision++
        const layout = publicStep ? layoutCorrections(call, validation) : undefined
        const editable = editablePaths(call, validation)
        if (layout?.rename) editable.push(layout.rename)
        const difference = publicStep ? compareProposals(this.#active, call, validation) : undefined
        this.#active = { original: structuredClone(call), validation, pathsOnly, revision: this.#revision, pages: new Map(),
            ...(publicStep ? componentRenames(call, validation, turn) : { conflicts: [], renames: [] }),
            editable, layout, difference, bindings: publicStep ? bindingOptions(call, validation) : [],
            objects: objectCorrections(call, validation) }
        if (layout) this.#active.suggestion = layoutSuggestion(this)
    }

    // Offer one focused decision per revision, only when all reported issues
    // have a safe projection. The model must still approve it or change course.
    reviewObjects() {
        const active = this.#active
        if (!active?.objects.length || active.objects.length !== active.validation.length || this.#reviewed === this.#revision) return
        this.#reviewed = this.#revision
        return { revision: this.#revision, edits: active.objects.map(({ path }) => ({ op: "keep_declared", path })) }
    }

    context(canSubmit = true, publicStep = true) {
        const active = this.#active
        if (!active) return
        const previous = active.pathsOnly ? undefined : submitted(active.original)
        if (!canSubmit) return { submitted: previous, editable: undefined }
        const conflicts = publicStep && active.conflicts.length > 0
        const rename = conflicts && active.renames.length > 0
        return {
            revision: this.#revision, editable: active.editable, submitted: previous,
            ...(conflicts && { componentConflicts: active.conflicts }),
            ...(rename && { componentRenames: active.renames.map(({ componentIndex }, option) => ({
                option, componentIndex, effect: "为无引用的重名组件分配新标识。",
            })), suggestedRepair: { revision: active.revision,
                edits: active.renames.map((_, option) => ({ op: "rename_component", option })) } }),
            ...(active.objects.length && { objects: active.objects }),
            correction: (conflicts ? rename ? "可按 componentRenames 选用 rename_component，其他问题仍须核对。" :
                "重名组件的引用归属无法确认或超出本轮修改范围。请完整重提并核对布局和关联。" : "") +
                (active.objects.length ? "objects 的 retained 是可原样保留的已声明属性，具体值不回显。若满足需求，可用 repair_proposal 对相应 path 提交 op=keep_declared，勿传 value。" : "") +
                (active.editable.length || active.bindings.length || active.layout?.edits?.length ? "可用 repair_proposal 仅修改标出的位置，保留其余配置。" : "") +
                "可依据 validation 用 " + active.original.tool + " 完整重提、补查或换用其他可用方案。仍须通过全部检查。无法完成时用 explanation 说明原因。",
        }
    }

    apply(args: Call["args"], changes: BindingChange[] = [], turn?: Turn): Call {
        const active = this.#active
        const parsed = parseToolInput(proposalCorrectionSchema, args)
        if (!parsed.success) throw rejectedInput(parsed.validation)
        if (!active || parsed.data.revision !== this.#revision) {
            throw rejectedInput([{ path: ["revision"], code: "revision", reason: "使用当前提案的 revision。" }])
        }
        const allowed = new Map(active.editable.map(path => [JSON.stringify(path), path]))
        const objects = new Map(active.objects.map(item => [JSON.stringify(item.path), item]))
        const copy = structuredClone(active.original)
        const layoutEdits: LayoutEdit[] = []
        const names = new Set<number>()
        const bindings: number[] = []
        const removals = new Map<unknown[], number[]>()
        // Project first, so a separately authorized leaf edit cannot be lost
        // if it comes before keep_declared in the model's input.
        for (const [index, edit] of parsed.data.edits.entries()) {
            if (edit.op !== "keep_declared") continue
            const key = JSON.stringify(edit.path)
            const item = objects.get(key)
            const owner = item && parent(copy.args, item.path)
            const node: unknown = item && owner && Reflect.get(owner, item.path.at(-1)!)
            if (!item || !node || typeof node !== "object" || Array.isArray(node)) {
                throw rejectedInput([{ path: ["edits", index], code: "edit_path", reason: "keep_declared 仅可用于 objects 中标出的位置，每个位置一次。" }])
            }
            objects.delete(key)
            for (const property of Object.keys(node)) {
                if (!item.retained.includes(property)) Reflect.deleteProperty(node, property)
            }
        }
        for (const [index, edit] of parsed.data.edits.entries()) {
            if (edit.op === "keep_declared") continue
            if (edit.op === "rename_component") {
                const item = active.renames[edit.option]
                if (!item || names.has(edit.option)) throw rejectedInput([{ path: ["edits", index], code: "edit_path",
                    reason: "只可选择当前 componentRenames 中的 option，每项一次。" }])
                names.add(edit.option)
                continue
            }
            if (edit.op === "apply_binding") {
                bindings.push(edit.option)
                continue
            }
            if (edit.op === "place_component" || edit.op === "remove" && edit.path[1] === "layout" && typeof edit.path.at(-1) === "number") {
                layoutEdits.push(edit)
                continue
            }
            const key = JSON.stringify(edit.path)
            const path = allowed.get(key)
            const node = path && parent(copy.args, path)
            const name = path?.at(-1)
            if (Array.isArray(node) && typeof name === "number" && path?.at(-2) === "inputs") {
                if (edit.op !== "remove") throw rejectedInput([{ path: ["edits", index], code: "edit_path",
                    reason: "此处只能 remove 标出的输出别名。修改原始输入列需要完整重提。" }])
                allowed.delete(key)
                const indices = removals.get(node) ?? []
                indices.push(name)
                removals.set(node, indices)
                continue
            }
            if (name === "pageFilters" && edit.op !== "remove")
                throw rejectedInput([{ path: ["edits", index], code: "edit_path", reason: "关联详情上的 pageFilters 只可整项移除。修改其他接收方请按需重提方案。" }])
            if (!node || name === undefined || name === "id" && (edit.op !== "set" || typeof edit.value !== "string") ||
                edit.op === "remove" && (Array.isArray(node) || !Object.hasOwn(node, name)) ||
                edit.op === "set" && edit.value === undefined) {
                throw rejectedInput([{ path: ["edits", index], code: "edit_path", reason: "只可使用 editable 中的位置，每个位置一次。删除时属性须已存在，设置时须提供 value。" }])
            }
            allowed.delete(key)
            if (edit.op === "remove") Reflect.deleteProperty(node, name)
            else Reflect.set(node, name, edit.value)
        }
        // All paths use the original revision, even when several indices are removed.
        for (const [list, indices] of removals) {
            for (const i of indices.sort((a, b) => b - a)) list.splice(i, 1)
        }
        if (names.size) {
            if (bindings.length || layoutEdits.length ||
                !isDeepStrictEqual(active.renames, componentRenames(copy, active.validation, turn).renames)) {
                throw rejectedInput([{ path: ["edits"], code: "edit_path", reason: "改名只适用于本修订的原引用和目标，不能同时更改其他绑定。" }])
            }
            for (const index of names) {
                const { componentIndex, id } = active.renames[index]!
                Reflect.set(parent(copy.args, ["candidate", "components", componentIndex, "id"])!, "id", id)
            }
        }
        applyLayoutEdits(copy, active.layout?.edits ?? [], layoutEdits)
        if (bindings.length) applyBindingOptions(copy, active.bindings, bindings, changes)
        if (isDeepStrictEqual(copy, active.original)) {
            throw rejectedInput([{ path: ["edits"], code: "unchanged", reason: "提案没有变化，请依据原校验结果修改或重新规划。" }])
        }
        return copy
    }
}
