import { randomUUID } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import { displayChanges, displayColumns } from "../../shared/display-plan/document.js"
import { conditionKey, displayLimits, planSize } from "../../shared/schemas/workspace-blocks/display-plan.js"
import { uuidSchema } from "../../shared/schemas/identifiers.js"
import type { WorkspaceDocument } from "../../shared/schemas/workspace.js"
import type { DisplayChanges } from "../../shared/schemas/workspace-requests.js"
import { ServiceError } from "../errors.js"
import { DEFAULT_REQUEST_BODY_BYTES } from "../request-limits.js"

export function assertDisplayChanges(before: WorkspaceDocument, after: WorkspaceDocument, declared?: DisplayChanges) {
    if (!isDeepStrictEqual(displayChanges(before, after), declared)) {
        throw new ServiceError("conflict", "列显示规则的修改清单与工作台不一致，请刷新后重试。", "workspace_display_conflict")
    }
}

function invalidIdentity(): never {
    throw new ServiceError("invalid_input", "请保留原列的规则编号和顺序，新增规则应追加到末尾。", "workspace_display_identity")
}

// Work on a detached document. A first save can contain an earlier draft that uses
// the same temporary identifiers. Only this pair of documents shares the mapping.
export function prepareDisplayWrite(input: WorkspaceDocument, previous?: WorkspaceDocument, assigned = new Map<string, string>()) {
    if (!displayColumns(input).size) return input
    const document = structuredClone(input)
    const prior = previous && displayColumns(previous)
    const owners = new Map<string, string>()
    for (const [key, { plan }] of prior ?? []) {
        for (const { id } of plan.rules) owners.set(id, key)
    }
    const seen = new Set<string>()
    for (const [key, { plan }] of displayColumns(document)) {
        const old = prior?.get(key)?.plan
        if (old) {
            if (!old.bindingFingerprint || (plan.bindingFingerprint && plan.bindingFingerprint !== old.bindingFingerprint)) invalidIdentity()
            plan.bindingFingerprint = old.bindingFingerprint
        }
        let last = -1
        let added = false
        for (const [i, rule] of plan.rules.entries()) {
            if (!uuidSchema.safeParse(rule.id).success || seen.has(rule.id)) invalidIdentity()
            seen.add(rule.id)
            const id = assigned.get(rule.id) ?? rule.id
            if (owners.has(id) && owners.get(id) !== key) invalidIdentity()
            const equivalent = old?.rules.find((item) => conditionKey(item.when) === conditionKey(rule.when))
            if (equivalent && equivalent.id !== id) {
                // Repeating an unchanged rule with a temporary ID is a no-op, never a replacement.
                if (owners.has(id) || equivalent.then.value !== rule.then.value) invalidIdentity()
                rule.id = equivalent.id
            } else if (owners.has(id)) rule.id = id
            else {
                added = true
                const official = randomUUID()
                assigned.set(rule.id, official)
                rule.id = official
                continue
            }
            const position = old!.rules.findIndex((item) => item.id === rule.id)
            if (added || position <= last) invalidIdentity()
            last = position
            if (equivalent?.then.value === rule.then.value) plan.rules[i] = structuredClone(equivalent)
        }
    }
    return document
}

// Server-assigned binding fingerprints are part of the persisted size budget.
export function assertStoredDisplayLimits(document: WorkspaceDocument) {
    const columns = displayColumns(document)
    if (!columns.size) return
    let total = 0
    for (const { plan } of columns.values()) {
        const bytes = planSize(plan)
        total += bytes
        if (!plan.bindingFingerprint || bytes > displayLimits.bytes || total > displayLimits.documentBytes) {
            throw new ServiceError("invalid_input", "列显示规则过多，请减少规则或缩短文字。", "workspace_display_limit")
        }
    }
    if (Buffer.byteLength(JSON.stringify(document)) > DEFAULT_REQUEST_BODY_BYTES) {
        throw new ServiceError("invalid_input", "单个工作台文档不能超过 1 MiB。", "workspace_display_limit")
    }
}
