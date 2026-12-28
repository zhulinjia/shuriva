import { isDeepStrictEqual } from "node:util"
import { proposalCorrectionSchema, submittedReadSchema, submittedStatementSchema } from "./schemas/proposal-correction.js"
import { proposalSchema } from "./schemas/workspace-tool-input.js"
import { declarations } from "./tools/declarations.js"
import type { Call } from "./turn-state.js"
import { rejectedInput, parseToolInput, type Feedback } from "./validation-feedback.js"

type Path = Feedback["path"]
export const correctionTools = declarations([{
    name: "repair_proposal", inputSchema: proposalCorrectionSchema, rawInput: true,
    description: "复制 revision，用 edits 局部修正提案。editable 中的路径可 set 并提供 value，或 remove 可选属性或标出的 inputs 数组项。objects 中的路径只可 keep_declared，保留原有合法属性。路径须原样照抄。整个提案将重新校验。",
}])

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
export function rejectedBindings(call: Call, issues: Feedback[]) {
    if (call.tool !== "propose_workspace" || !issues.some(({ code }) =>
        code === "control_field" || code === "control_type" || code === "control_operator" ||
        code === "control_query" || code === "query_input_alias" || code === "query_input_unavailable")) return
    const { mode, candidate } = call.args
    if (!candidate || typeof candidate !== "object") return
    const queries = "queries" in candidate && Array.isArray(candidate.queries) ? candidate.queries :
        "operations" in candidate && Array.isArray(candidate.operations) ? candidate.operations.flatMap(op =>
            op?.type === "query.add" || op?.type === "query.replace" ? [op.query] : []) : []
    const controls = issues.map(({ path }) => {
        if (path.at(-1) === "queryId") return Reflect.get(parent(call.args, path) ?? {}, "queryId")
        if (path.at(-3) !== "controls" && path.at(-3) !== "pageFilters") return
        const owner = parent(call.args, path.slice(0, -2))
        const entry = parent(call.args, path)
        if (owner && entry) return [Reflect.get(owner, "queryId"), Reflect.get(entry, "field"), Reflect.get(entry, "operator")]
    })
    return { mode, queries, controls }
}

const locked = new Set(["*", "__proto__", "constructor", "prototype", "mode", "destination", "independent",
    "sourceId", "datasourceId", "tableName", "table", "id", "componentId", "targetId", "queryId", "type",
    "apiActions", "actions", "filters", "defaultValue", "rowFrom", "rowsFrom", "script", "subview", "display",
    "rules", "dictionary", "trigger", "operation", "orderBy", "parameters", "inputs", "editPlan"])

// The model may keep a strict object's declared members, never replace the
// object or supply keys to remove. Only the rejected revision knows the rest.
function objectCorrections(call: Call, issues: Feedback[]) {
    if (call.tool !== "propose_workspace") return []
    const objects = []
    for (const { path, code, stage, allowedProperties, unknownCount } of issues) {
        if (stage !== "contract" || code !== "unrecognized_keys" || !allowedProperties?.length || !unknownCount ||
            path[0] !== "candidate" || path[1] !== "components" && path[1] !== "operations" ||
            typeof path[2] !== "number" || path.length < 4 || path.some(k => locked.has(String(k)))) continue
        const owner = parent(call.args, path)
        const name = path.at(-1)!
        if (!owner || !Object.hasOwn(owner, name)) continue
        const node: unknown = Reflect.get(owner, name)
        if (!node || typeof node !== "object" || Array.isArray(node)) continue
        const retained = allowedProperties.filter(key => Object.hasOwn(node, key))
        if (!retained.length || Object.keys(node).length !== retained.length + unknownCount) continue
        objects.push({ path, retained })
    }
    return objects
}

function editablePaths(call: Call, issues: Feedback[]) {
    const paths = new Map<string, Path>()
    const add = (path: Path) => paths.set(JSON.stringify(path), path)
    for (const { path, code } of issues) {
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
        if (["candidate", "queries", "operations", "components", "query", "component", "changes", "controls", "pageFilters"].includes(key)) continue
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
    #previous?: ReturnType<typeof submitted>
    #active?: { original: Call; validation: Feedback[]; editable: Path[]; objects: ReturnType<typeof objectCorrections> }

    get active() { return this.#active }
    get hasPrevious() { return !!this.#previous }

    // Replanning retires the editable revision. Only its filtered query
    // projection can inform the next decision, never the original payload.
    replan() {
        this.#previous = this.#active && submitted(this.#active.original)
        this.#active = undefined
    }

    clear() {
        this.#active = undefined
        this.#previous = undefined
    }

    reject(call: Call, validation: Feedback[]) {
        this.#previous = undefined
        this.#revision++
        this.#active = { original: structuredClone(call), validation, editable: editablePaths(call, validation),
            objects: objectCorrections(call, validation) }
    }

    // Offer one focused decision per revision, only when all reported issues
    // have a safe projection. The model must still approve it or change course.
    reviewObjects() {
        const active = this.#active
        if (!active?.objects.length || active.objects.length !== active.validation.length || this.#reviewed === this.#revision) return
        this.#reviewed = this.#revision
        return { revision: this.#revision, edits: active.objects.map(({ path }) => ({ op: "keep_declared", path })) }
    }

    context(canSubmit = true) {
        const active = this.#active
        if (!active) return this.#previous && { submitted: this.#previous }
        const previous = submitted(active.original)
        if (!canSubmit) return { submitted: previous, editable: undefined }
        return {
            revision: this.#revision, editable: active.editable, submitted: previous,
            ...(active.objects.length && { objects: active.objects }),
            correction: (active.objects.length ? "优先用 repair_proposal。objects 的 retained 是原样保留的已声明属性，具体值不回显。请核对需求，若这些属性已足够，对每个相应 path 提交 op=keep_declared，勿传 value。若需要补充表达意图或不确定，请完整重提或说明限制。" : "") +
                (active.editable.length ? "可局部修改 editable 中的属性，也" : "") +
                "可依据 validation 用 " + active.original.tool + " 完整重提，仍须通过全部检查。可查缺少的资料或用 replan 重新规划。无法完成时用 explanation 说明原因。",
        }
    }

    apply(args: Call["args"]): Call {
        const active = this.#active
        const parsed = parseToolInput(proposalCorrectionSchema, args)
        if (!parsed.success) throw rejectedInput(parsed.validation)
        if (!active || parsed.data.revision !== this.#revision) {
            throw rejectedInput([{ path: ["revision"], code: "revision", reason: "使用当前提案的 revision。" }])
        }
        const allowed = new Map(active.editable.map(path => [JSON.stringify(path), path]))
        const objects = new Map(active.objects.map(item => [JSON.stringify(item.path), item]))
        const copy = structuredClone(active.original)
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
            if (!node || name === undefined || edit.op === "remove" && (Array.isArray(node) || !Object.hasOwn(node, name)) ||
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
        if (isDeepStrictEqual(copy, active.original)) {
            throw rejectedInput([{ path: ["edits"], code: "unchanged", reason: "提案没有变化，请依据原校验结果修改或重新规划。" }])
        }
        return copy
    }
}
