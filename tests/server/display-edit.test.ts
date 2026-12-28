import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { applyDisplayEdit, displayFeedback } from "../../server/ai/display-edit.js"
import { editPlanSchema } from "../../server/workspaces/editing/schemas/edit-plan.js"
import { matchesDisplayEdit } from "../../server/ai/display-result.js"
import { displayColumns } from "../../shared/display-plan/document.js"
import { compileDisplayPlan } from "../../shared/display-plan/evaluate.js"
import { workspaceDocumentSchema, type WorkspaceDocument } from "../../shared/schemas/workspace.js"
import { uuidSchema } from "../../shared/schemas/identifiers.js"

type Action = Parameters<typeof applyDisplayEdit>[1]
const base = workspaceDocumentSchema.parse({
    version: 2, title: "Rules", description: "",
    queries: [{
        id: "q",
        datasourceId: randomUUID(),
        table: "t",
        fields: ["address", "label", "internal"],
        filters: [],
        operation: { id: "data.query", version: 2 } as const,
        sql: "SELECT address, label, internal FROM t WHERE internal = :p0",
        parameters: {"p0":"private"},
    }],
    components: [{
        id: "a", title: "A", type: "table", queryId: "q",
        columns: [{ field: "address", label: "地址", width: 160, format: "plain" }, { field: "internal", hidden: true }],
    }, { id: "b", title: "B", type: "table", queryId: "q" }],
})
const domain: Action = { kind: "displayRule", targetId: "a", field: "address", operation: "add",
    conditions: [{ operator: "emailDomain", value: "@example.test" }], result: "-" }
const replace: Action = { kind: "displayRule", targetId: "a", field: "address", operation: "replace", ruleRef: "ref", rulePosition: "recent", result: "未填写" }
const remove: Action = { kind: "displayRule", targetId: "a", field: "address", operation: "remove", ruleRef: "ref" }

function draft(...args: Parameters<typeof applyDisplayEdit>) {
    const result = applyDisplayEdit(...args)
    assert.equal(result.kind, "draft", JSON.stringify(result))
    assert.equal(result.mode, "edit")
    assert.equal(result.presentation, "live")
    assert.ok(matchesDisplayEdit(args[0], result.document, args[1], args[2]))
    return result.document
}

function firstRule(doc: WorkspaceDocument) {
    const { componentId, field, plan } = [...displayColumns(doc).values()][0]!
    const rule = plan.rules[0]!
    return { plan, rule, refs: new Map([["ref", { componentId, field, ruleId: rule.id, recent: true }]]) }
}

test("one visible output only, exact domain with ASCII folding, no query, sibling or formatting changes", () => {
    const before = structuredClone(base)
    for (const action of [domain, { ...domain, result: "—" }, { ...domain, result: "domaine privé" }]) {
        const next = draft(base, action, new Map())
        const { plan, rule } = firstRule(next)
        assert.equal(rule.then.value, action.result)
        assert.ok(uuidSchema.safeParse(rule.id).success)
        const check = compileDisplayPlan(plan)
        assert.equal(check.evaluate("local@EXAMPLE.test").kind, "text")
        for (const raw of ["@example.test", "two@@example.test", "a@x.example.test", "a@example.test ", "a@example.test.extra", null]) {
            assert.equal(check.evaluate(raw).kind, "inherit")
        }
        const expected = structuredClone(base)
        const table = expected.components[0]
        assert.ok(table?.type === "table" && table.columns?.[0])
        table.columns[0].displayPlan = plan
        assert.deepEqual(next, expected)
        assert.deepEqual(base, before)
        assert.equal(applyDisplayEdit(next, action, new Map()).kind, "text")
    }
})

test("replace uses the scoped reference, preserves an unspoken condition and rejects partial or stale references", () => {
    const initial = draft(base, domain, new Map())
    const { refs, rule } = firstRule(initial)
    const next = draft(initial, replace, refs)
    assert.deepEqual(firstRule(next).rule, { ...rule, then: { op: "literal", value: "未填写" } })
    const repeated = applyDisplayEdit(next, replace, refs)
    assert.equal(repeated.kind, "text")
    assert.doesNotMatch(JSON.stringify(repeated), /example\.test|private|未填写/)
    for (const patch of [{ ruleRef: undefined }, { ruleRef: "stale" }, { field: "label" }, { targetId: "b" },
        { join: "any" as const }]) {
        assert.equal(applyDisplayEdit(initial, { ...replace, ...patch }, refs).kind, "question")
    }
    assert.equal(applyDisplayEdit(initial, { ...replace, rulePosition: 2 }, refs).kind, "question")
    assert.equal(applyDisplayEdit(initial, { ...replace, conditions: [{ operator: "isEmpty", value: "空值" }], result: "空值" }, refs).kind, "question")
    const changed = draft(next, { ...replace, result: undefined, conditions: [{ operator: "eq", value: "ready" }] }, refs)
    assert.deepEqual(firstRule(changed).rule.then, firstRule(next).rule.then)
})

test("removal requires both a scoped handle and selected position and removes the last bare column without losing ordinary settings", () => {
    for (const targetId of ["a", "b"]) {
        const initial = draft(base, { ...domain, targetId }, new Map())
        const { refs } = firstRule(initial)
        const action = { ...remove, targetId }
        assert.equal(applyDisplayEdit(initial, action, refs).kind, "question")
        assert.equal(applyDisplayEdit(initial, { ...action, result: "-" }, refs).kind, "question")
        assert.deepEqual(draft(initial, { ...action, rulePosition: 1 }, refs), base)
    }
})

test("untrusted or unsupported operations clarify without disclosing rules, filters or extra literal values", () => {
    const cases: Partial<Action>[] = [
        { field: "unknown" }, { field: "internal" }, { targetId: "gone" }, { ruleRef: "ref" }, { rulePosition: 1 },
        { conditions: [{ operator: "isEmpty", ignoreCase: true }] }, { conditions: [{ operator: "eq" }] },
        { conditions: [{ operator: "emailDomain", value: "invalid domain" }] },
    ]
    for (const patch of cases) {
        const result = applyDisplayEdit(base, { ...domain, ...patch }, new Map())
        assert.equal(result.kind, "question")
        assert.doesNotMatch(JSON.stringify(result), /example\.test|private/)
    }
})

test("only structured values determine the column and literal, retired evidence fields are rejected", () => {
    const next = draft(base, { ...domain, field: "label", result: "example.test" }, new Map())
    assert.equal([...displayColumns(next).values()][0]?.field, "label")
    assert.equal(firstRule(next).rule.then.value, "example.test")
    assert.ok(!editPlanSchema.safeParse({ actions: [{ ...domain, resultSymbol: "dash" }] }).success)
    assert.ok(!editPlanSchema.safeParse({ actions: [domain], requirements: { display: {} } }).success)
})

test("bounded multi-condition rules, explicit case choice, conflicts and non-text empty checks", () => {
    const action: Action = { ...domain, field: "label", join: "any", result: "其他", conditions: [
        { operator: "startsWith", value: "XX", ignoreCase: true }, { operator: "isEmpty" },
    ] }
    const first = draft(base, action, new Map())
    const check = compileDisplayPlan(firstRule(first).plan)
    for (const value of ["XX1", "xx", null, ""]) assert.equal(check.evaluate(value).kind, "text")
    for (const value of [0, false, " "]) assert.equal(check.evaluate(value).kind, "inherit")
    const covered: Action = { ...action, join: undefined, conditions: [{ operator: "eq", value: "XX1" }] }
    const issues = displayFeedback(first, { actions: [covered] }, new Map())
    assert.deepEqual(issues?.[0]?.path, ["actions", 0, "conditions"])
    assert.doesNotMatch(JSON.stringify(issues), /XX1|其他/)
    const feedback = applyDisplayEdit(first, covered, new Map())
    assert.equal(feedback.kind, "question")
    assert.doesNotMatch(JSON.stringify(feedback), /XX1|其他/)
})
