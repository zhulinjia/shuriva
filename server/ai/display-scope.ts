import { chartDates } from "./chart-dates.js"
import { randomBytes } from "node:crypto"
import { displayColumns } from "../../shared/display-plan/document.js"
import { containingSubview } from "../../shared/workspace-subviews.js"
import type { WorkspaceDocument } from "../../shared/schemas/workspace.js"
import type { AssistantContinuation } from "../../shared/schemas/assistant-turn.js"
import type { DisplayCondition } from "../../shared/schemas/workspace-blocks/display-plan.js"

type DisplayReference = { componentId: string; field: string; ruleId: string; recent?: boolean }
export type DisplayReferences = ReadonlyMap<string, DisplayReference>

// This map lives for one checked turn only. A later edit gets new, unrelated handles,
// even for the same session, workspace, revision and field.
export function displayScope(document: WorkspaceDocument | undefined, continuation?: AssistantContinuation, full = document) {
    const refs = new Map<string, DisplayReference>()
    const displayRules: { targetId: string; field: string; ruleRef: string; recent?: true }[] = []
    const previous = continuation?.previousInstruction
    const hint = previous?.startsWith("display-rule:") ? previous : undefined
    const literals = new Set<string>()
    function collect(test: DisplayCondition) {
        if ("items" in test) test.items.forEach(collect)
        else if (test.op !== "isEmpty") literals.add(test.expected.toLowerCase())
    }
    // A selected table narrows the outgoing projection, but old text might still
    // refer to a different table from an earlier turn.
    if (full) for (const { plan } of displayColumns(full).values()) {
        for (const rule of plan.rules) {
            collect(rule.when)
            // The built-in placeholder is public and also occurs inside ordinary dates and IDs.
            if (rule.then.value !== "-") literals.add(rule.then.value.toLowerCase())
        }
    }
    if (full) for (const item of full.components) {
        if (item.type === "table" && item.recordView?.kind === "alert") literals.add(String(item.recordView.threshold))
        if (item.type !== "placeholder") for (const control of item.pageFilters ?? []) {
            if (control.defaultValue !== undefined) literals.add(control.defaultValue.toLowerCase())
        }
        if ((item.type === "metric" || item.type === "count") && item.kpi) {
            for (const value of [item.kpi.target, item.kpi.baseline, item.kpi.warning?.value]) {
                if (value !== undefined) literals.add(String(value))
            }
        }
        if (item.type !== "chart") continue
        for (const value of [item.analysis?.target, item.analysis?.warning, item.time?.from, item.time?.to,
            item.appearance?.xTitle, item.appearance?.yTitle, item.appearance?.unit]) {
            if (value !== undefined) literals.add(String(value).toLowerCase())
        }
    }
    if (document) for (const { componentId, field, plan } of displayColumns(document).values()) {
        const item = document.components.find(c => c.id === componentId)
        if (item && containingSubview(document, item)) continue
        for (const rule of plan.rules) {
            const recent = hint === "display-rule:" + JSON.stringify([componentId, field, rule.id])
            if (displayRules.length >= 96 && !recent) continue
            const ruleRef = randomBytes(9).toString("base64url")
            refs.set(ruleRef, { componentId, field, ruleId: rule.id, recent })
            displayRules.push({ targetId: componentId, field, ruleRef, ...(recent && { recent: true as const }) })
        }
    }
    const short = new Set([...literals].filter((s) => /^[a-z0-9_]{1,3}$/.test(s)))
    for (const token of short) literals.delete(token)
    function project(text?: string) {
        if (!text || text.startsWith("display-rule:")) return
        const lower = text.toLowerCase()
        const numbers = lower.normalize("NFKC").replace(/(?<=\d),(?=\d{3}(?:\D|$))/gu, "")
        // "0" and "A" may be private constants on their own, but the digits of
        // a date and the letters within a different identifier have no provenance.
        if (short.size && (lower + " " + numbers).match(/[a-z0-9_]+/g)?.some((word) => short.has(word))) return
        for (const date of chartDates(numbers)) if (literals.has(date)) return
        for (const literal of literals) if (lower.includes(literal) || numbers.includes(literal)) return
        return text
    }
    return { displayRules: displayRules.length ? displayRules : undefined, refs, project }
}
