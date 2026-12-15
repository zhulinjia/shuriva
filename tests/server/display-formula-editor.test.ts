import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { compileDisplayFormula } from "../../server/workspaces/display-formula.js"
import type { DisplayPlan, DisplayRule } from "../../shared/schemas/workspace-blocks/display-plan.js"
import {
    formulaExamples, formulaFunctions, formulaRange, formulaSource, insertFunction,
} from "../../src/components/workspace-blocks/table/columns/display-formula-source.js"
import { proposeDisplayRule, proposeRule, describeCondition, ruleForm } from "../../src/components/workspace-blocks/table/columns/display-rule-form.js"

test("domain helpers agree on rejected separators without misidentifying generic extraction", () => {
    for (const expected of ["a/b", "a\\b", "@x", "x y"]) {
        const form = { op: "email" as const, expected, value: "-", insensitive: true }
        assert.ok("error" in proposeDisplayRule(undefined, form, randomUUID(), false))
        assert.equal(compileDisplayFormula('emailDomain(v1, ' + JSON.stringify(expected) + ') ? "-" : v1').ok, false)
        const rule = compile('asciiEq(afterOnce(v1, "@"), ' + JSON.stringify(expected) + ') ? "-" : v1')
        assert.ok(ruleForm(rule).preserved)
        assert.doesNotMatch(describeCondition(rule.when), /邮箱域名/)
    }
})

function compile(source: string) {
    const result = compileDisplayFormula(source)
    assert.ok(result.ok, JSON.stringify(result))
    return result.rule
}

function roundTrip(rule: DisplayRule) {
    const source = formulaSource(rule)
    assert.ok(source)
    const parsed = compile(source)
    assert.deepEqual({ ...parsed, id: rule.id }, rule)
}

test("every example and function inserts a complete formula that round trips through the server compiler", () => {
    for (const { source } of formulaExamples) roundTrip(compile(source))
    for (const { name } of formulaFunctions) {
        const completion = insertFunction("", 0, 0, name)
        assert.ok(completion)
        roundTrip(compile(completion.text))
    }
    const prefix = 'v1.startsWith("甲") && asciiCo'
    const appended = insertFunction(prefix, prefix.length, prefix.length, "asciiContains")!
    assert.equal(appended.text, 'v1.startsWith("甲") && asciiContains(v1, "内容")')
    assert.equal(appended.text.slice(appended.start, appended.end), "内容")
    const replaced = insertFunction("旧条件 ? \"替换\" : v1", 0, 3, "isEmpty")!
    assert.equal(replaced.text, 'isEmpty(v1) ? "替换" : v1')
    assert.equal(insertFunction("", 0, 0, "unknown"), undefined)
})

test("reverse conversion preserves mixed groups, separator inputs, case, Unicode and escaped literal boundaries", () => {
    for (const source of [
        '(v1 == "A" || v1 == "B") && asciiEndsWith(v1, "b") ? "组" : v1',
        'asciiEq(afterOnce(v1, "@"), "not a domain") ? "结果" : v1',
        'afterOnce(v1, "🙂").contains("甲") ? "🎯" : v1',
        'asciiStartsWith(afterOnce(v1, "/"), "M") || isEmpty(v1) ? "空" : v1',
        'v1 == "A" || v1 == "B" || v1 == "C" ? "组" : v1',
    ]) roundTrip(compile(source))
    const literal = '汉字 "引号" \\ 路径 ? v1 : "尾部"'
    roundTrip({ id: randomUUID(), when: { op: "text.eq", input: { op: "cell" }, expected: literal }, then: { op: "literal", value: literal } })
    const rule = compile('v1 == "x" ? "-" : v1')
    assert.equal(formulaSource({ ...rule, when: { op: "all", items: [rule.when] } }), undefined)
    const group = { op: "any" as const, items: [rule.when, rule.when] }
    assert.equal(formulaSource({ ...rule, when: { op: "any", items: [group, rule.when] } }), undefined)
    const long = compile('v1 == "' + "界".repeat(256) + '" ? "-" : v1')
    assert.equal(formulaSource({ ...rule, when: { op: "any", items: [long.when, long.when, long.when] } }), undefined)
})

test("a reused rule is an independent snapshot and replacing it keeps the target ID and position", () => {
    const original = compile('v1.startsWith("A") && v1.endsWith("a") ? "第一组" : v1')
    const plan: DisplayPlan = { version: 1, rules: [original] }
    const frozen = structuredClone(plan)
    const derived = compile(formulaSource(original)!.replace('"A"', '"B"').replace("第一组", "第二组"))
    const targetId = randomUUID()
    const addition = proposeRule(plan, derived, targetId, false)
    assert.ok("plan" in addition)
    assert.deepEqual(addition.plan.rules, [original, { ...derived, id: targetId }])
    assert.deepEqual(plan, frozen)
    assert.ok("error" in proposeRule(plan, original, randomUUID(), false))
    const changed = compile(formulaSource(derived)!.replace("第二组", "改后"))
    const replacement = proposeRule(addition.plan, changed, targetId, true)
    assert.ok("plan" in replacement)
    assert.deepEqual(replacement.plan.rules, [original, { ...changed, id: targetId }])
    assert.equal(addition.plan.rules[1]?.then.value, "第二组")
    assert.ok("error" in proposeRule(addition.plan, changed, randomUUID(), true))
})

test("compiler line and column positions select the intended UTF-16 range in a normalized textarea", () => {
    const text = 'v1 == "甲" &&\r\nv1 == "🎯" ) ? "-" : v1'
    const invalid = compileDisplayFormula(text)
    assert.ok(!invalid.ok)
    const range = formulaRange(text, invalid.line, invalid.column)
    assert.equal(text.replace("\r\n", "\n").slice(range.start, range.end), ")")
    assert.deepEqual(formulaRange("甲\n🎯", 2, 1), { start: 2, end: 4 })
    assert.deepEqual(formulaRange("甲\n🎯", 2, 2), { start: 4, end: 4 })
})
