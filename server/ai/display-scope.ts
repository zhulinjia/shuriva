import { privateDates, containsPrivateDate } from "./time-evidence.js"
import { randomBytes } from "node:crypto"
import { displayColumns } from "../../shared/display-plan/document.js"
import { containingSubview } from "../../shared/workspace-subviews.js"
import type { WorkspaceDocument } from "../../shared/schemas/workspace.js"
import type { AssistantContinuation } from "../../shared/schemas/assistant-turn.js"
import type { DisplayCondition } from "../../shared/schemas/workspace-blocks/display-plan.js"

type DisplayReference = { componentId: string; field: string; ruleId: string; recent?: boolean }
export type DisplayReferences = ReadonlyMap<string, DisplayReference>

function protectTable(item: Extract<WorkspaceDocument["components"][number], { type: "table" }>, protect: (value: unknown) => void) {
    if (item.recordView?.kind === "cards" || item.recordView?.kind === "list") {
        for (const section of item.recordView.sections ?? []) protect(section.title)
    }
    if (item.recordView?.kind === "alert") protect(item.recordView.threshold)
    for (const row of item.controls ?? []) protect(row.defaultValue)
    for (const column of item.columns ?? []) {
        protect(column.group)
        for (const entry of column.dictionary ?? []) {
            protect(entry.value)
            protect(entry.label)
        }
        for (const rule of column.rules ?? []) for (const condition of rule.when) {
            protect(condition.value)
            for (const value of condition.values ?? []) protect(value)
        }
    }
}

// This map lives for one checked turn only. A later edit gets new, unrelated handles,
// even for the same session, workspace, revision and field.
export function displayScope(document: WorkspaceDocument | undefined, continuation?: AssistantContinuation, full = document,
    extraPrivate: Iterable<unknown> = []) {
    const refs = new Map<string, DisplayReference>()
    const displayRules: { targetId: string; field: string; position: number; ruleRef: string; recent?: true }[] = []
    let totalRules = 0
    const hint = continuation?.recentRule
    const dates = privateDates(full)
    const literals = new Set(dates)
    function protect(value: unknown) {
        if (value != null && value !== "") literals.add(String(value).toLowerCase())
    }
    for (const value of extraPrivate) protect(value)
    for (const query of full?.queries ?? []) for (const row of query.filters) protect(row.value)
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
        if (item.type === "count") for (const row of item.filters ?? []) protect(row.value)
        if (item.type === "table") protectTable(item, protect)
        if (item.type !== "placeholder") for (const control of item.pageFilters ?? []) {
            if (control.defaultValue !== undefined) literals.add(control.defaultValue.toLowerCase())
        }
        if ((item.type === "metric" || item.type === "count") && item.kpi) {
            for (const value of [item.kpi.target, item.kpi.baseline, item.kpi.warning?.value]) {
                if (value !== undefined) literals.add(String(value))
            }
        }
        if (item.type !== "chart") continue
        for (const value of [item.analysis?.target, item.analysis?.warning,
            item.appearance?.xTitle, item.appearance?.yTitle, item.appearance?.unit]) {
            if (value !== undefined) literals.add(String(value).toLowerCase())
        }
    }
    if (document) for (const { componentId, field, plan } of displayColumns(document).values()) {
        const item = document.components.find(c => c.id === componentId)
        if (item && containingSubview(document, item)) continue
        for (const [index, rule] of plan.rules.entries()) {
            const recent = hint?.componentId === componentId && hint.field === field && hint.ruleId === rule.id
            totalRules++
            if (displayRules.length >= 96) {
                if (!recent) continue
                // Keep the recent rule in a full directory without leaving a usable stale reference.
                refs.delete(displayRules.pop()!.ruleRef)
            }
            const ruleRef = randomBytes(9).toString("base64url")
            refs.set(ruleRef, { componentId, field, ruleId: rule.id, recent })
            displayRules.push({ targetId: componentId, field, position: index + 1, ruleRef, ...(recent && { recent: true as const }) })
        }
    }
    const short = new Set([...literals].filter((s) => /^[a-z0-9_]{1,3}$/.test(s)))
    for (const token of short) literals.delete(token)
    function project(text?: string) {
        if (!text) return
        const lower = text.toLowerCase()
        const numbers = lower.normalize("NFKC").replace(/(?<=\d),(?=\d{3}(?:\D|$))/gu, "")
        // "0" and "A" may be private constants on their own, but the digits of
        // a date and the letters within a different identifier have no provenance.
        if (short.size && (lower + " " + numbers).match(/[a-z0-9_]+/g)?.some((word) => short.has(word))) return
        if (containsPrivateDate(numbers, dates)) return
        for (const literal of literals) if (lower.includes(literal) || numbers.includes(literal)) return
        return text
    }
    // Only for the history of completed drafts. A redacted fragment must
    // never support an answer, bind a value, or continue a pending task.
    function history(text: string) {
        if (project(text)) return text
        if (containsPrivateDate(text, dates)) return
        // Index every match before replacement. A short code can be part
        // of a longer protected label, and two labels can overlap.
        const normalized = text.normalize("NFKC").toLowerCase()
        const original = text.toLowerCase()
        if (original.length !== text.length || normalized.length !== text.length) return
        const ends = new Uint32Array(text.length)
        for (const source of new Set([original, normalized])) {
            for (const literal of literals) {
                if (!literal) continue
                for (let at = source.indexOf(literal); at >= 0; at = source.indexOf(literal, at + 1)) {
                    ends[at] = Math.max(ends[at]!, at + literal.length)
                }
            }
            if (short.size) for (const token of source.matchAll(/[a-z0-9_]+/gu)) {
                if (short.has(token[0])) ends[token.index] = Math.max(ends[token.index]!, token.index + token[0].length)
            }
        }
        let masked = ""
        let end = 0
        for (let i = 0; i < text.length; i++) {
            if (ends[i] && i >= end) masked += "…"
            end = Math.max(end, ends[i]!)
            if (i >= end) masked += text[i]
        }
        return masked.replace(/[\s…]/gu, "") && project(masked)
    }
    return { displayRules: displayRules.length ? displayRules : undefined,
        displayRulesOmitted: totalRules - displayRules.length || undefined, refs, project, history }
}

// A specialist receives only a requirement from the current plan. Drop an unsafe
// requirement as a whole so a partly hidden rule can never become executable.
export function taskRequirement(document: WorkspaceDocument, requirement?: string) {
    if (!requirement) return
    const privateInputs = document.queries.flatMap(query => [
        query.datasourceId, query.sql, ...Object.values(query.parameters ?? {}),
    ])
    return displayScope(undefined, undefined, document, privateInputs).project(requirement)
}
