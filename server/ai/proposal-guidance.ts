import { isDeepStrictEqual } from "node:util"
import { layoutDiagnosis, layoutNodes, nodeId } from "../../shared/workspace-layout.js"
import { submittedLayoutSchema } from "./schemas/proposal-correction.js"
import { atLocation, entryContract, structure } from "./proposal-view.js"
import { DRAFT_FEEDBACK_LIMIT, type Feedback } from "./validation-feedback.js"
import type { ProposalStore } from "./proposal-store.js"
import type { LayoutEdit } from "./layout-correction.js"

type Active = NonNullable<ProposalStore["active"]>
type Edit = LayoutEdit | { op: "set"; path: Feedback["path"]; value: string }
type Tree = NonNullable<ReturnType<typeof submittedLayoutSchema.safeParse>["data"]>

// An option is a proposed change to one rejected revision. It never supplies
// missing business content, changes the allowed paths or executes a tool.
function layoutOption(active: Active, tree: Tree): { edits: Edit[]; effect: string } | undefined {
    const layout = active.layout
    if (!layout) return
    const { path, constraint } = layout.issue
    const kind = constraint?.layout?.kind
    if (layout.edits) {
        const place = layout.edits.filter(edit => edit.op === "place_component")
        if (kind === "missing") return { edits: place, effect: "按组件下标顺序补到根容器末尾，核对位置是否合适。" }
        if (place.length === 1) return { edits: place, effect: "在原位置替换引用，保留尺寸、权重和相邻节点。" }
        // Multiple missing leaves do not establish which one belongs here.
        if (!place.length) return { edits: layout.edits, effect: "只移除此处多余节点，同级后续位置前移。" }
        return
    }
    if (!active.editable.some(item => isDeepStrictEqual(item, path))) return
    if (layout.rename) {
        const used = new Set([...tree.components.map(c => c.id), ...layoutNodes(tree.layout).map(nodeId)])
        let i = 1
        while (used.has("group_" + i)) i++
        return { edits: [{ op: "set", path, value: "group_" + i }], effect: "只改冲突容器或面板的标识，核对筛选锚点。" }
    }
    if (atLocation(tree, path.slice(1)) === undefined) return
    if (kind === "root_tab" || kind === "tab_group" && atLocation(tree, [...path.slice(1, -3), "type"]) === "container") {
        return { edits: [{ op: "remove", path }], effect: "取消此处不适用的标签页设置，保留节点。" }
    }
    if (kind === "filter_anchor") return { edits: [{ op: "remove", path }], effect: "去掉无效锚点，核对默认筛选位置是否合适。" }
}

// Only report the shape of the submitted region. A component's role comes
// from the registered contracts, never its ID, display name or query text.
function site(active: Active) {
    const { args } = active.original
    const issue = active.layout?.issue
    if (!issue) return
    const { path, constraint } = issue
    const relation = constraint?.layout
    const node = path.slice(0, -1)
    const parent = node.length === 2 || path.at(-1) === "children" ? node : node.slice(0, -2)
    const siblings = atLocation(args, [...parent, "children"])
    const group = structure(atLocation(args, parent))
    const roles = new Set<number>()
    if (relation?.componentIndex !== undefined) roles.add(relation.componentIndex)
    for (const index of relation?.missingComponentIndices ?? []) roles.add(index)
    return {
        kind: relation?.kind,
        ...(Array.isArray(siblings) && "settings" in group && { group: group.settings, childCount: siblings.length }),
        ...(roles.size && { components: [...roles].slice(0, DRAFT_FEEDBACK_LIMIT).map(index => ({
            index, contract: entryContract("components", atLocation(args, ["candidate", "components", index])),
        })), ...(roles.size > DRAFT_FEEDBACK_LIMIT && { more: true }) }),
    }
}

// Preview only structural relationships on a disposable copy via the same
// edit resolver used at submission. This is not a full acceptance receipt.
export function layoutSuggestion(store: ProposalStore) {
    const active = store.active
    if (!active?.layout || active.validation.length !== 1) return
    const tree = submittedLayoutSchema.safeParse(active.original.args.candidate).data
    if (!tree) return
    const option = layoutOption(active, tree)
    if (!option) return
    const suggestedRepair = { revision: active.revision, edits: option.edits }
    const copy = store.apply(suggestedRepair)
    const edited = submittedLayoutSchema.safeParse(copy.args.candidate).data
    if (!edited) return
    const remaining = layoutDiagnosis(edited)
    return { suggestedRepair, effect: option.effect, layoutCheck: remaining?.layout.kind ?? "clear" }
}

function bindingGuidance(active: Active) {
    if (!active.bindings.length) return
    const bindingOptions = active.bindings.map((item, option) => ({ option, ...item }))
    const candidates = bindingOptions.filter(item => item.change === "metric")
    const single = candidates.length === 1 ? candidates[0] : bindingOptions.length === 1 ? bindingOptions[0] : undefined
    const binding = active.validation[0]?.constraint?.binding
    const suggest = single && binding && active.validation.length === 1 && !binding.query?.more && !binding.moreAlternatives &&
        !binding.alternatives?.some(q => q.more) && single.removeQueryIndex === undefined
    return { bindingOptions,
        ...(suggest && { suggestedRepair: { revision: active.revision, edits: [{ op: "apply_binding", option: single.option }] } }),
        correction: "核对 validation 中的 binding 和原统计口径。consumers 是本次共享查询的组件下标，编辑时用操作下标。可用 repair_proposal 提交 suggestedRepair 或自选 bindingOptions 的 option。metric 改用聚合输出，field 换输出字段，query 改绑查询，removeQueryIndex 或 drop_unused 会移除指定的未用查询。保留其他配置并核对受影响的引用，提交后完整复验。也可补查或重新设计，结构相容不代表业务等价。" }
}

export function repairGuidance(active: Active) {
    if (active.original.tool !== "propose_workspace") return
    const { candidate } = active.original.args
    const counts: Record<string, number> = {}
    for (const key of ["queries", "components", "operations"]) {
        const entries = atLocation(candidate, [key])
        if (Array.isArray(entries)) counts[key] = entries.length
    }
    const areas = new Set<string>()
    for (const { path } of [...active.objects, ...active.editable.map(path => ({ path })), ...active.layout?.edits ?? [], ...active.bindings]) {
        if (path[0] === "candidate" && typeof path[1] === "string" &&
            ["queries", "components", "layout", "operations"].includes(path[1])) areas.add(path[1])
    }
    if (active.bindings.some(item => item.removeQueryIndex !== undefined)) areas.add("queries")
    if (active.renames.length) areas.add("components")
    const option = active.suggestion
    return {
        ...bindingGuidance(active),
        repairImpact: { submitted: counts, localAreas: [...areas], site: site(active),
            ...(option && { effect: option.effect, layoutCheck: option.layoutCheck }) },
        ...(option && { suggestedRepair: option.suggestedRepair,
            correction: "若效果符合需求，调用 repair_proposal 提交 suggestedRepair 即可。只改列出的位置，保留查询和组件定义。layoutCheck 仅预演布局关系，clear 表示未见其他结构错误，其他值为仍待处理的类型。也可另选改法、查资料或重提。整份提案仍需校验。" }),
    }
}
