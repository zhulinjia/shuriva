import type { ConcreteEdits } from "../workspaces/editing/schemas/edit-commands.js"
import type { z } from "zod"
import { chartSchema } from "../../shared/schemas/workspace-blocks/chart.js"
import { workspaceDocumentSchema, type WorkspaceDocument } from "../../shared/schemas/workspace.js"
import { canInspect, ownedBlocks } from "../../shared/workspace-subviews.js"
import { getWorkspaceComponentBinding, validateWorkspaceComponentBinding, type WorkspaceBindingSources } from "../workspaces/runtime-validation.js"
import { bindingIssue } from "./draft-validation.js"
import type { GenerationScope } from "./generation-sources.js"
import { drilldownSchema, type Proposal } from "./schemas/workspace-tool-input.js"
import { prepareSubview } from "./subview-plan.js"
import type { WorkspaceDraftIssue } from "./tools/types.js"
import { draftIssue, draftSchemaIssues } from "./validation-feedback.js"

type Path = WorkspaceDraftIssue["path"]
type PointDetail = { targetId: string; path: Path; settings: z.infer<typeof drilldownSchema> }

// Keep the unmodified public proposal for checks, repair and checkpoint replay.
// Only declarations on chart definitions are consumed. All other keys still
// reach the regular strict document / operation validators.
export function separatePointDetails(input: Proposal, current?: WorkspaceDocument) {
    const sources: ConcreteEdits = { actions: [] }
    const details: PointDetail[] = []
    const issues: WorkspaceDraftIssue[] = []
    function component(item: unknown, path: Path) {
        if (!item || typeof item !== "object" || !("type" in item) || !["chart", "count", "metric"].includes(String(item.type)) ||
            !("id" in item) || typeof item.id !== "string" || !("drilldown" in item)) return item
        const { drilldown, ...publicChart } = item
        const parsed = drilldownSchema.safeParse(drilldown)
        if (!parsed.success) {
            for (const issue of draftSchemaIssues(parsed.error)) issues.push({ ...issue, path: [...path, ...issue.path] })
        } else details.push({ targetId: item.id, path, settings: parsed.data })
        return publicChart
    }
    const candidate = { ...input.candidate }
    if (input.mode === "operations" && Array.isArray(candidate.operations)) {
        candidate.operations = candidate.operations.map((op: unknown, i) => {
            if (!op || typeof op !== "object" || !("type" in op) || op.type !== "component.add" || !("component" in op)) return op
            const item = component(op.component, ["operations", i, "component", "drilldown"])
            if (!("deriveFrom" in op)) return { ...op, component: item }
            const { deriveFrom, ...rest } = op
            const source = current?.components.find(c => c.id === deriveFrom)
            const type = item && typeof item === "object" && "type" in item && item.type === "chart" && "chartType" in item
                ? chartSchema.shape.chartType.safeParse(item.chartType).data : undefined
            if (!source || !type || !item || typeof item !== "object" || !("id" in item) || typeof item.id !== "string" || source.layout?.hidden || source.type !== "chart" &&
                (source.type !== "table" || source.rowsFrom || source.subview))
                issues.push(draftIssue("invalid_binding", ["operations", i, "deriveFrom"], "仅可引用当前可见的独立表格或图表作为派生来源。"))
            else sources.actions.push({ kind: "addView", targetId: source.id, outputId: item.id, chartType: type })
            return { ...rest, component: item }
        })
    } else if ((input.mode === "create" || input.mode === "replace") && Array.isArray(candidate.components)) {
        candidate.components = candidate.components.map((item: unknown, i) => component(item, ["components", i, "drilldown"]))
    }
    const origin = sources.actions.length ? sources : undefined
    return { proposal: details.length || origin ? { ...input, candidate } : input, details, issues, origin }
}

// Resolve against the fully bound public result, after protected settings and
// private children have been restored. Never attach to a pre-existing owner
// when an isolated insertion had to allocate a different ID.
export function attachPointDetails(document: WorkspaceDocument, details: PointDetail[], scope: GenerationScope,
    known: WorkspaceBindingSources, identities: Map<string, { id: string; queryId: string }>, previous?: WorkspaceDocument) {
    const paths = new Map<string, Path>()
    const issues: WorkspaceDraftIssue[] = []
    let draft = document
    for (const { targetId, settings, path } of details) {
        const fail = (reason: string, at = path) => issues.push(draftIssue("invalid_binding", at, reason))
        const owner = draft.components.find(item => item.id === targetId)
        if (!owner || owner.type !== "chart" && owner.type !== "count" && owner.type !== "metric" || previous?.components.some(item => item.id === targetId)) {
            fail("请为新增组件使用独立 id。已有组件通过 component.update 的 changes.drilldown 调整明细。")
            continue
        }
        if (!canInspect(owner, draft)) {
            fail("点选明细要求 xField 是查询中唯一的分组维度，不能同时使用 splitBy。时间粒度切换本身不提供明细。")
            continue
        }
        if (ownedBlocks(draft, targetId).length) {
            fail("图表已有明细，不能重复定义。已有入口通过 component.update 的 changes.drilldown 调整。")
            continue
        }
        const base = draft.queries.find(query => query.id === owner.queryId)!
        const table = known.get(base.datasourceId)?.tables.find(item => item.name === base.table)
        const invalid = settings.fields.findIndex(field => !table?.columns.some(column => column.name === field))
        if (invalid >= 0) {
            fail("明细字段尚未核实或不可用。请检查图表来源及同表可读原始列，不能引用聚合输出。", [...path, "fields", invalid])
            continue
        }
        const prepared = prepareSubview(draft, { kind: "subview", targetId, ...settings }, scope, identities.get(targetId))
        if (!("draft" in prepared)) {
            fail("kind" in prepared && prepared.kind === "question" ? prepared.text : "无法创建该图表的点选明细。")
            continue
        }
        const { child } = prepared
        identities.set(targetId, { id: child.id, queryId: child.queryId })
        for (const id of [targetId, child.id]) {
            try {
                validateWorkspaceComponentBinding(getWorkspaceComponentBinding(prepared.draft, id), scope.bindings)
            } catch (error) {
                // Apply the document validator's safe error policy. Only the
                // public declaration is addressable, never the private query.
                const index = prepared.draft.components.findIndex(item => item.id === id)
                issues.push({ ...bindingIssue(error, prepared.draft, index), path })
                break
            }
        }
        draft = prepared.draft
        paths.set(child.queryId, path)
    }
    if (issues.length) return { issues }
    const parsed = workspaceDocumentSchema.safeParse(draft)
    if (!parsed.success) return { issues: [draftIssue("invalid_document", details[0]!.path,
        "加入明细后文档校验未通过，请检查独立查询、组件容量和入口绑定。")] }
    return { document: parsed.data, paths }
}
