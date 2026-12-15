import assert from "node:assert/strict"
import test from "node:test"
import { changeDisplayPlan } from "../../shared/display-plan/edit.js"
import { compileDisplayPlan, DisplayPageBudget } from "../../shared/display-plan/evaluate.js"
import {
    displayPlanSchema, type DisplayCondition, type DisplayPlan, type DisplayRule,
} from "../../shared/schemas/workspace-blocks/display-plan.js"

const cell = { op: "cell" } as const
const inherit = { kind: "inherit" }
const text = (ruleId: string, value: string) => ({ kind: "text", ruleId, value })
const eq = (expected: string) => ({ op: "text.eq", input: cell, expected } as const)
const rule = (id: string, when: DisplayCondition, value = "-"): DisplayRule => ({ id, when, then: { op: "literal", value } })
const plan = (...rules: DisplayRule[]): DisplayPlan => ({ version: 1, rules })

function rejectPlan(input: unknown) {
    assert.equal(displayPlanSchema.safeParse(input).success, false)
    assert.throws(() => compileDisplayPlan(input), (error) => error instanceof Error && !(error instanceof RangeError))
}

test("a whole-cell override requires the exact domain, one separator and a nonempty local part", () => {
    const domain = "example.test"
    const compiled = compileDisplayPlan(plan(rule("r1", {
        op: "text.eq", input: { op: "text.afterOnce", input: cell, separator: "@" }, expected: domain, case: "asciiInsensitive",
    })))
    for (const value of ["a@example.test", "名@EXAMPLE.Test", "x.y+1@Example.tEST"]) {
        assert.deepEqual(compiled.evaluate(value), text("r1", "-"))
    }
    for (const value of [
        "a@other.test", "a@sub.example.test", "a@example.test.ext", "a@example.test ", "a@ example.test",
        "a@exampleXtest", "@example.test", "a@", "a@@example.test", "a@b@example.test", domain, "", null, 0, false,
    ]) assert.deepEqual(compiled.evaluate(value), inherit)
})

test("text operations preserve spaces, compare literals and fold only ASCII letters when requested", () => {
    const exact = compileDisplayPlan(plan(rule("a", eq(" A.* "))))
    assert.deepEqual(exact.evaluate(" A.* "), text("a", "-"))
    for (const value of [" A.*", " AXX ", " a.* ", "A.*"]) assert.deepEqual(exact.evaluate(value), inherit)
    const unicode = compileDisplayPlan(plan(rule("u", {
        op: "text.eq", input: { op: "text.afterOnce", input: cell, separator: "🪴" }, expected: "KÉ", case: "asciiInsensitive",
    })))
    assert.deepEqual(unicode.evaluate("x🪴kÉ"), text("u", "-"))
    for (const value of ["x🪴KÉ", "x🪴Ké", "x🪴kÉ🪴KÉ"]) assert.deepEqual(unicode.evaluate(value), inherit)
})

test("nested conditions read the original value, respect first match and never feed replacement text back in", () => {
    const input = plan(
        rule("first", { op: "all", items: [
            { op: "text.startsWith", input: cell, expected: "A" },
            { op: "any", items: [
                { op: "text.endsWith", input: cell, expected: ".end" },
                { op: "text.contains", input: cell, expected: "[x]" },
            ] },
        ] }, "TOKEN"),
        rule("later", { op: "text.endsWith", input: cell, expected: ".end" }, "other"),
        rule("last", eq("TOKEN"), "<b>text</b>"),
    )
    const original = structuredClone(input)
    const values = Object.freeze(["A.end", "A[x]z", "Axz", "B.end", "B[x]", "TOKEN", "A.end"])
    const expected = [
        text("first", "TOKEN"), text("first", "TOKEN"), inherit, text("later", "other"), inherit,
        text("last", "<b>text</b>"), text("first", "TOKEN"),
    ]
    const compiled = compileDisplayPlan(input)
    assert.deepEqual(compiled.page(values), expected)
    assert.deepEqual(values.map((value) => compiled.evaluate(value)), expected)
    assert.deepEqual(compiled.page([]), [])
    assert.deepEqual(compileDisplayPlan(JSON.parse(JSON.stringify(input))).page(values), expected)
    assert.deepEqual(input, original)
})

test("empty, absent, non-text and unsupported values are distinct without coercion or returning private inputs", () => {
    const compiled = compileDisplayPlan(plan(rule("empty", { op: "isEmpty", input: cell }, "空"), rule("string", eq("0"))))
    for (const value of [null, ""]) assert.deepEqual(compiled.evaluate(value), text("empty", "空"))
    for (const value of [false, 0, true, " ", "\t"]) assert.deepEqual(compiled.evaluate(value), inherit)
    assert.deepEqual(compiled.evaluate("0"), text("string", "-"))
    assert.deepEqual(compiled.evaluate(undefined), { kind: "error", code: "field_missing" })
    for (const value of [[], { private: "not a scalar" }, { toString: () => assert.fail("must not coerce objects") }]) {
        assert.deepEqual(compiled.evaluate(value), { kind: "error", code: "invalid_input" })
    }
})

test("unselected branches, dynamic references, unknown versions and malformed node shapes are rejected before evaluation", () => {
    const valid = rule("a", eq("a"))
    for (const invalid of [
        null, "true", {}, { version: 2, rules: [valid] }, { ...plan(valid), script: "true" }, plan(),
        ...[null, true, "a", {}, [null], [123]].map((rules) => ({ version: 1, rules })),
        plan(valid, rule("a", eq("b"))), { version: 1, rules: [{ ...valid, then: cell }] },
        { version: 1, rules: [{ ...valid, then: { ...valid.then, href: "example" } }] },
    ]) rejectPlan(invalid)
    for (const when of [
        { op: "any", items: [] }, { op: "all", items: [] },
        { op: "any", items: [eq("a"), { op: "unknown" }] },
        { op: "all", items: [eq("a"), { ...eq("b"), input: { ...cell, field: "other" } }] },
        { ...eq("a"), input: { op: "row" } }, { ...eq("a"), expected: cell }, { ...eq("a"), case: "locale" },
        eq(""), ...["", "@@"].map((separator) => ({ ...eq("a"), input: { op: "text.afterOnce", input: cell, separator } })),
    ]) rejectPlan({ version: 1, rules: [{ ...valid, when }] })
})

test("literal limits count Unicode code points and the column limit counts serialized UTF-8 bytes", () => {
    const many = Array.from({ length: 8 }, (_, i) => rule("r" + i, eq(String(i))))
    assert.ok(displayPlanSchema.safeParse(plan(...many)).success)
    rejectPlan(plan(...many, rule("extra", eq("extra"))))
    const full = "🪴".repeat(256)
    assert.deepEqual(compileDisplayPlan(plan(rule("a", eq(full), full))).evaluate(full), text("a", full))
    rejectPlan(plan(rule("a", eq(full + "x"))))
    rejectPlan(plan(rule("a", eq("x"), full + "x")))
    const heavy = plan(...many.map(({ id, when }) => rule(id, when, full)))
    assert.ok(Buffer.byteLength(JSON.stringify(heavy)) > 8192)
    rejectPlan(heavy)
})

test("rule and column node limits are independent of depth and encoded length", () => {
    // One any, fifteen pairs of comparison and cell, and one result make 32 nodes.
    const group = (id: string): DisplayRule => rule(id, {
        op: "any", items: Array.from({ length: 15 }, (_, i) => eq(id + i)),
    })
    const full = ["a", "b", "c", "d"].map(group)
    assert.deepEqual(compileDisplayPlan(plan(...full)).evaluate("d14"), text("d", "-"))
    const overflow = plan(...full, rule("extra", eq("extra")))
    assert.ok(Buffer.byteLength(JSON.stringify(overflow)) < 8192)
    rejectPlan(overflow)
    rejectPlan(plan(rule("a", { op: "any", items: Array.from({ length: 16 }, (_, i) => eq(String(i))) })))
})

test("excessive depth and cyclic inputs are rejected before recursive validation", () => {
    let nested: DisplayCondition = eq("leaf")
    for (let i = 0; i < 6; i++) nested = { op: "any", items: [eq("x"), nested] }
    assert.deepEqual(compileDisplayPlan(plan(rule("ok", nested))).evaluate("leaf"), text("ok", "-"))
    rejectPlan(plan(rule("deep", { op: "any", items: [nested] })))
    for (let i = 0; i < 10_000; i++) nested = { op: "any", items: [eq("x"), nested] }
    rejectPlan(plan(rule("deep", nested)))
    const loop: DisplayCondition = { op: "any", items: [] }
    loop.items.push(loop)
    rejectPlan(plan(rule("loop", loop)))
})

test("a page over its scan budget fails as a whole and does not poison later evaluations", () => {
    const compiled = compileDisplayPlan(plan(rule("a", { op: "text.contains", input: cell, expected: "hit" })))
    const values = ["hit", ...Array<string>(199).fill("x".repeat(12_000))]
    assert.deepEqual(compiled.page(values), values.map(() => ({ kind: "error", code: "budget_exceeded" })))
    const normal = Array<string>(200).fill("hit")
    assert.deepEqual(compiled.page(normal), normal.map(() => text("a", "-")))
    const extraRow = [...normal, "hit"]
    assert.deepEqual(compiled.page(extraRow), extraRow.map(() => ({ kind: "error", code: "budget_exceeded" })))
    const exact = "x".repeat(2 * 1024 * 1024 - 3)
    assert.deepEqual(compiled.page(["hit", exact]), [text("a", "-"), inherit])
    assert.deepEqual(compiled.evaluate(exact + "🪴"), { kind: "error", code: "budget_exceeded" })
})

test("edits preserve identities and order, ignore semantic repeats and reject ambiguous or missing targets", () => {
    const a = rule("a", eq("A"))
    const b = rule("b", eq("B"))
    const initial = changeDisplayPlan(undefined, { kind: "add", rule: a })
    assert.ok(initial)
    const both = changeDisplayPlan(initial, { kind: "add", rule: b })
    assert.ok(both)
    assert.deepEqual(both.rules.map(({ id }) => id), ["a", "b"])
    const baseline = structuredClone(both)
    const again = rule("new", { ...eq("A"), case: "exact" })
    assert.deepEqual(changeDisplayPlan(both, { kind: "add", rule: again }), baseline)
    const replacement = rule("a", eq("A"), "changed")
    const updated = changeDisplayPlan(both, { kind: "replace", rule: replacement })
    assert.ok(updated)
    assert.deepEqual(updated.rules.map(({ id, then }) => [id, then.value]), [["a", "changed"], ["b", "-"]])
    assert.deepEqual(changeDisplayPlan(updated, { kind: "remove", id: "a" })?.rules, [updated.rules[1]])
    assert.equal(changeDisplayPlan(initial, { kind: "remove", id: "a" }), undefined)
    assert.throws(() => changeDisplayPlan(both, { kind: "add", rule: rule("c", eq("A"), "different") }))
    assert.throws(() => changeDisplayPlan(both, { kind: "add", rule: rule("b", eq("C")) }))
    assert.throws(() => changeDisplayPlan(both, { kind: "replace", rule: rule("missing", eq("C")) }))
    assert.throws(() => changeDisplayPlan(both, { kind: "remove", id: "missing" }))
    assert.deepEqual(both, baseline)
})

test("a demonstrably broader earlier rule cannot silently shadow a later condition", () => {
    const broad = rule("prefix", { op: "text.startsWith", input: cell, expected: "abc" })
    const narrow = rule("specific", eq("abcdef"), "second")
    assert.throws(() => changeDisplayPlan(plan(broad), { kind: "add", rule: narrow }))
    const valid = changeDisplayPlan(plan(narrow), { kind: "add", rule: broad })
    assert.ok(valid)
    assert.deepEqual(compileDisplayPlan(valid).evaluate("abcdef"), text("specific", "second"))
})
test("multiple displayed fields share one execution budget for the entire component response", () => {
    const budget = new DisplayPageBudget()
    const evaluate = compileDisplayPlan(plan(rule("a", eq("x"))))
    const large = ["x".repeat(1100000), "x"]
    assert.equal(evaluate.page(large, budget)[1]?.kind, "text")
    assert.deepEqual(evaluate.page(large, budget), large.map(() => ({ kind: "error", code: "budget_exceeded" })))
    assert.equal(evaluate.page(large)[1]?.kind, "text")
})
