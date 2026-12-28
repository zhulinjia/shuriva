import { hashKey, type QueryClient } from "@tanstack/react-query"
import { displayChanges, displayColumns } from "@shared/display-plan/document"
import type { WorkspaceDocument } from "@shared/schemas/workspace"
import { workspaceQueryPageSchema } from "@shared/schemas/workspace-results"
import { displayPage, displayPageIssue } from "../../../components/workspace-blocks/table/cells/display-page.js"

type Target = { componentId: string; field: string }
type SingleEdit = Target & { action: "add" | "replace" | "remove"; index: number }
export type DisplayEdit = SingleEdit | { action: "mixed" }
type Saved = { id: string; revision: number; document: WorkspaceDocument }

function tableFor(document: WorkspaceDocument, componentId: string) {
    const table = document.components.find((item) => item.id === componentId)
    return table?.type === "table" ? table : undefined
}

function withoutPlan(document: WorkspaceDocument, { componentId, field }: Target) {
    const copy = structuredClone(document)
    const table = tableFor(copy, componentId)
    const column = table?.columns?.find((item) => item.field === field)
    if (table && column) {
        delete column.displayPlan
        if (!Object.entries(column).some(([key, value]) => key !== "field" && value !== undefined)) {
            table.columns = table.columns?.filter((item) => item !== column)
            if (!table.columns?.length) delete table.columns
        }
    }
    return hashKey([copy])
}

// Only a single, isolated operation can skip review. Dropping an entire column,
// query or table must never look like removing a rule from a surviving field.
export function displayEdit(before: WorkspaceDocument, after: WorkspaceDocument): DisplayEdit | undefined {
    const changes = displayChanges(before, after)?.columns
    if (!changes?.length) return
    const mixed = { action: "mixed" } as const
    const target = changes[0]!
    if (changes.length !== 1 || withoutPlan(before, target) !== withoutPlan(after, target)) return mixed
    const { componentId, field } = target
    const rules = (document: WorkspaceDocument) =>
        tableFor(document, componentId)?.columns?.find((item) => item.field === field)?.displayPlan?.rules ?? []
    const prior = rules(before)
    const next = rules(after)
    if (next.length === prior.length + 1 && hashKey(prior) === hashKey(next.slice(0, -1))) {
        return { componentId, field, action: "add", index: prior.length }
    }
    const index = prior.findIndex((rule, i) => hashKey([rule]) !== hashKey([next[i]]))
    if (index < 0) return mixed
    const rest = prior.filter((_, i) => i !== index)
    if (hashKey(rest) === hashKey(next)) return { componentId, field, action: "remove", index }
    if (next[index]?.id === prior[index]!.id && hashKey(rest) === hashKey(next.filter((_, i) => i !== index))) {
        return { componentId, field, action: "replace", index }
    }
    return mixed
}

function displayTarget(document: WorkspaceDocument, edit: SingleEdit) {
    const table = tableFor(document, edit.componentId)
    const column = table?.columns?.find((item) => item.field === edit.field)
    return { column, label: "「" + (table?.title ?? edit.componentId) + "」的「" + (column?.label ?? edit.field) + "」列" }
}

// The key prefix includes source, session and saved revision. Only an active
// table observer owns the current page, never a total, retained page or history read.
export function currentPageError(
    client: QueryClient, prefixFor: (datasourceId: string) => readonly unknown[], document: WorkspaceDocument, edit: SingleEdit,
) {
    const { column, label } = displayTarget(document, edit)
    if (!column?.displayPlan) return
    const table = tableFor(document, edit.componentId)
    const query = document.queries.find((item) => item.id === table?.queryId)
    if (!query) return
    const queryPrefix = prefixFor(query.datasourceId)
    const active = client.getQueryCache().findAll({
        type: "active", queryKey: [...queryPrefix, edit.componentId],
        predicate: ({ queryKey }) => queryKey.length === queryPrefix.length + 3 && queryKey.at(-1) === true,
    })
    const state = active.length === 1 ? active[0]?.state : undefined
    if (!state || state.status !== "success" || state.fetchStatus !== "idle" || state.isInvalidated) return
    const page = workspaceQueryPageSchema.safeParse(state.data)
    if (!page.success || !page.data.rows.length) return
    const columns = table?.columns ?? []
    const decisions = displayPage(columns, page.data.rows, undefined, query.fields)
    const reason = displayPageIssue(columns, decisions, column.field)
    if (reason) return label + "未通过检查。" + reason + "未应用本次修改。"
}

// A new rule receives its permanent ID on the server. Compare all other state,
// including the order and IDs of previous rules, before publishing a success message.
export function savedDisplayFeedback(
    expected: WorkspaceDocument, edit: DisplayEdit | undefined, styles: string[],
    saved: Saved, workspaceId?: string, revision?: number, beforeCopy?: WorkspaceDocument,
): { message: string; verified: boolean; recentRule?: import("@shared/schemas/assistant-turn").AssistantContinuation["recentRule"] } {
    const mismatch = { verified: false, message: "无法核实本次保存结果，请刷新工作台后检查显示设置。" }
    if ((workspaceId && saved.id !== workspaceId) || saved.revision !== (revision ?? 0) + 1) return mismatch
    const candidate = structuredClone(expected)
    if (edit && edit.action !== "mixed") {
        const { column, label } = displayTarget(saved.document, edit)
        const proposed = displayTarget(candidate, edit).column?.displayPlan
        const plan = column?.displayPlan
        if (proposed && plan) {
            proposed.bindingFingerprint = plan.bindingFingerprint
            if (edit.action === "add" && plan.rules[edit.index] && proposed.rules[edit.index]) {
                proposed.rules[edit.index]!.id = plan.rules[edit.index]!.id
            }
        }
        if (hashKey([candidate]) !== hashKey([saved.document])) return mismatch
        const id = edit.action === "remove" ? undefined : plan?.rules[edit.index]?.id
        const recentRule = id ? { componentId: edit.componentId, field: edit.field, ruleId: id } : undefined
        const action = { add: "新增", replace: "修改", remove: "移除" }[edit.action]
        const counts = plan ? "当前页命中数见表头。" : ""
        return {
            verified: true, recentRule,
            message: label + "已" + action + "显示规则，已保存。仅影响本表显示与复制，详情、查询和已授权导出仍使用原值。" + counts,
        }
    }
    if (beforeCopy && edit?.action === "mixed") {
        // Copies, including their owned tables, receive fresh rule identities.
        // Keep the source and all rule content in the full comparison below.
        const stored = displayColumns(saved.document)
        for (const [key, { componentId, plan }] of displayColumns(candidate)) {
            if (beforeCopy.components.some(item => item.id === componentId)) continue
            const persisted = stored.get(key)?.plan
            if (!persisted?.bindingFingerprint || persisted.rules.length !== plan.rules.length) return mismatch
            plan.bindingFingerprint = persisted.bindingFingerprint
            plan.rules.forEach((rule, i) => { rule.id = persisted.rules[i]!.id })
        }
    }
    if (hashKey([candidate]) !== hashKey([saved.document])) return mismatch
    if (beforeCopy) return { verified: true, message: "副本及其显示规则已保存，原组件保持不变。" }
    const details = edit ? "工作台变更已保存，相关列的显示规则已改变。" : "已保存。" + styles.join("。") + "。"
    return { verified: true, message: details }
}
