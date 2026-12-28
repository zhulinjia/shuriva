import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { QueryClient, QueryObserver } from "@tanstack/react-query"
import { duplicateComponent } from "../../shared/duplicate-component.js"
import { prepareDisplayWrite } from "../../server/workspaces/display-write.js"
import { currentPageError, displayEdit, savedDisplayFeedback } from "../../src/app/community/workspaces/display-feedback.js"
import { losesTableSettings, styleChanges } from "../../src/app/community/workspaces/table-edit-review.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import type { DisplayRule } from "../../shared/schemas/workspace-blocks/display-plan.js"

const datasourceId = randomUUID()
const workspaceId = randomUUID()
const query = { id: "q", datasourceId, table: "people", fields: ["email"], operation: { id: "data.query", version: 2 } as const, sql: "SELECT email FROM people" }
const table = { id: "people", title: "会员", queryId: "q", type: "table" }
const rule = (id: string = randomUUID(), expected = "private-condition", value = "private-result"): DisplayRule => ({
    id, when: { op: "text.eq", input: { op: "cell" }, expected }, then: { op: "literal", value },
})
const documentFor = (columns?: object[]) => workspaceDocumentSchema.parse({
    version: 2, title: "业务", queries: [query], components: [{ ...table, columns }],
})
function withRules(...rules: DisplayRule[]) {
    return documentFor([{ field: "email", displayPlan: { version: 1, rules } }])
}

test("only a verified saved display change produces a private continuation with the official rule ID", () => {
    const initial = documentFor()
    const proposal = withRules(rule())
    const edit = displayEdit(initial, proposal)
    assert.deepEqual(edit, { componentId: "people", field: "email", action: "add", index: 0 })
    const official = rule()
    const saved = { id: workspaceId, revision: 6, document: withRules(official) }
    const table = saved.document.components[0]
    assert.ok(table?.type === "table" && table.columns?.[0]?.displayPlan)
    table.columns[0].displayPlan.bindingFingerprint = "x".repeat(43)
    const result = savedDisplayFeedback(proposal, edit, [], saved, workspaceId, 5)
    assert.ok(result.verified)
    assert.match(result.message, /会员.*email.*已保存.*仅影响本表显示与复制.*原值.*表头/)
    assert.deepEqual(result.recentRule, { componentId: "people", field: "email", ruleId: official.id })
    assert.doesNotMatch(JSON.stringify(result), /private-condition|private-result/)
    for (const wrong of [{ id: randomUUID() }, { revision: 5 }, { document: initial },
        { document: withRules(rule(official.id, "private-condition", "wrong")) }]) {
        const rejected = savedDisplayFeedback(proposal, edit, [], { ...saved, ...wrong }, workspaceId, 5)
        assert.equal(rejected.verified, false)
        assert.equal(rejected.recentRule, undefined)
        assert.doesNotMatch(rejected.message, /已保存|已应用/)
    }
    const revised = withRules(rule(official.id, "private-condition", "changed"))
    const replacement = displayEdit(saved.document, revised)
    assert.equal(replacement?.action, "replace")
    const next = savedDisplayFeedback(revised, replacement, [], { ...saved, revision: 7, document: revised }, workspaceId, 6)
    assert.deepEqual(next.recentRule, result.recentRule)
    assert.doesNotMatch(JSON.stringify(next), /private-condition|changed/)
})

test("only a new copy accepts server-assigned display rule identities while all conditions and source IDs stay exact", () => {
    const original = withRules(rule(), rule(randomUUID(), "second"))
    const first = original.components[0]
    assert.ok(first?.type === "table" && first.columns?.[0]?.displayPlan)
    first.columns[0].displayPlan.bindingFingerprint = "a".repeat(43)
    const proposal = structuredClone(original)
    duplicateComponent(proposal, proposal.components[0]!)
    const edit = displayEdit(original, proposal)
    assert.equal(edit?.action, "mixed")
    const document = prepareDisplayWrite(proposal, original)
    const [source, copy] = document.components
    assert.ok(source?.type === "table" && source.columns?.[0]?.displayPlan)
    assert.ok(copy?.type === "table" && copy.columns?.[0]?.displayPlan)
    const plan = copy.columns[0].displayPlan
    plan.bindingFingerprint = "b".repeat(43)
    const saved = { id: workspaceId, revision: 3, document }
    const verify = () => savedDisplayFeedback(proposal, edit, [], saved, workspaceId, 2, original)
    assert.equal(savedDisplayFeedback(proposal, edit, [], saved, workspaceId, 2).verified, false)
    assert.ok(verify().verified)
    assert.doesNotMatch(JSON.stringify(verify()), /private-/)
    plan.rules.reverse()
    assert.equal(verify().verified, false)
    plan.rules.reverse()
    source.columns[0].displayPlan.rules[0]!.id = randomUUID()
    assert.equal(verify().verified, false)
})

test("isolated removal keeps the other rules and clears the continuation, unlike table, field or extra setting loss", () => {
    const first = rule()
    const second = rule(randomUUID(), "other")
    const before = withRules(first, second)
    const after = withRules(second)
    assert.equal(displayEdit(before, after)?.action, "remove")
    const removed = documentFor()
    const deletion = displayEdit(after, removed)
    assert.equal(deletion?.action, "remove")
    const result = savedDisplayFeedback(removed, deletion, [], { id: workspaceId, revision: 4, document: removed }, workspaceId, 3)
    assert.ok(result.verified)
    assert.match(result.message, /移除/)
    assert.equal(result.recentRule, undefined)
    assert.equal(losesTableSettings(after, removed), true)
    assert.equal(displayEdit(before, removed)?.action, "mixed")
    assert.equal(displayEdit(before, { ...after, title: "also changed" })?.action, "mixed")
    assert.equal(displayEdit(before, { ...after, components: [] })?.action, "mixed")
    assert.equal(displayEdit(before, { ...after, queries: [] })?.action, "mixed")
    assert.equal(displayEdit(before, before), undefined)
})

test("plain formatting plus gray conditions and dictionary entries never claim a content replacement", () => {
    const before = documentFor()
    const styled = documentFor([{
        field: "email", format: "plain", rules: [{ when: [{ operator: "contains", value: "private-match" }], color: "gray" }],
        dictionary: [{ value: "private-value", label: "private-label" }],
    }])
    const styles = styleChanges(before, styled)
    const feedback = savedDisplayFeedback(styled, undefined, styles, { id: workspaceId, revision: 1, document: styled })
    assert.match(feedback.message, /会员.*email.*灰色标记.*字典映射/)
    assert.doesNotMatch(JSON.stringify(feedback), /替换|private-/)
    assert.equal(feedback.recentRule, undefined)
    assert.equal(displayEdit(before, styled), undefined)
    assert.deepEqual(styleChanges(before, documentFor([{ field: "email", format: "badge", label: "邮箱" }])), [])
})

test("preflight reads only the active authorized page for this session, source, revision and component", () => {
    const client = new QueryClient()
    const proposal = withRules(rule())
    const edit = displayEdit(documentFor(), proposal)
    assert.ok(edit && edit.action === "add")
    const prefix = (source: string) => ["live-workspace-query", source, 2, { kind: "saved", version: { id: workspaceId, revision: 4 } }]
    const key = [...prefix(datasourceId), "people", { offset: 50 }, true]
    const check = () => currentPageError(client, prefix, proposal, edit)
    const invalid = { rows: [{ email: {} }], hasMore: true }
    const observer = new QueryObserver(client, { queryKey: key, staleTime: Infinity })
    try {
        assert.equal(check(), undefined)
        client.setQueryData(key, invalid)
        assert.equal(check(), undefined)
        const unsubscribe = observer.subscribe(() => {})
        assert.match(check() ?? "", /会员.*email.*无法处理.*未应用/)
        assert.equal(currentPageError(client, (id) => [...prefix(id).slice(0, 3),
            { kind: "saved", version: { id: workspaceId, revision: 5 } }], proposal, edit), undefined)
        client.setQueryData(key, { rows: [], hasMore: false })
        assert.equal(check(), undefined)
        client.setQueryData(key, { rows: [{ email: "ordinary" }], hasMore: false })
        assert.equal(check(), undefined)
        client.setQueryData(key, { rows: [{ email: "x".repeat(2_100_000) }], hasMore: false })
        assert.match(check() ?? "", /超限/)
        void client.invalidateQueries({ queryKey: key, refetchType: "none" })
        assert.equal(check(), undefined)
        unsubscribe()
    } finally {
        observer.destroy()
        client.clear()
    }
})
