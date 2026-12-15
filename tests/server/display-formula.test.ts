import assert from "node:assert/strict"
import test from "node:test"
import { Environment } from "@marcbachmann/cel-js"
import { compileDisplayFormula } from "../../server/workspaces/display-formula.js"
import { compileDisplayPlan } from "../../shared/display-plan/evaluate.js"
import { uuidSchema } from "../../shared/schemas/identifiers.js"
import { displayRuleSchema } from "../../shared/schemas/workspace-blocks/display-plan.js"

function valid(source: string) {
    const result = compileDisplayFormula(source)
    assert.ok(result.ok, JSON.stringify(result))
    assert.ok(uuidSchema.safeParse(result.rule.id).success)
    assert.deepEqual(displayRuleSchema.parse(JSON.parse(JSON.stringify(result.rule))), result.rule)
    return result.rule
}

function invalid(source: string) {
    const result = compileDisplayFormula(source)
    assert.ok(!result.ok, source)
    assert.deepEqual(Object.keys(result).sort(), ["column", "line", "message", "ok"])
    assert.ok(result.message.length < 60 && result.line >= 1 && result.column >= 1)
    assert.match(result.message, /\p{Script=Han}/u)
    assert.doesNotMatch(result.message, /private-data|secretLabel|ParseError|TypeError/)
    return result
}

function matches(source: string, hit: unknown[], miss: unknown[]) {
    const rule = valid(source)
    const compiled = compileDisplayPlan({ version: 1, rules: [rule] })
    const decisions = compiled.page([...hit, ...miss])
    assert.deepEqual(decisions, [
        ...hit.map(() => ({ kind: "text", ruleId: rule.id, value: rule.then.value })), ...miss.map(() => ({ kind: "inherit" })),
    ])
    return rule
}

test("the CEL checker is called explicitly and no CEL evaluator is invoked, including on static expressions", (t) => {
    const parse = Environment.prototype.parse
    let checks = 0
    let executions = 0
    t.mock.method(Environment.prototype, "parse", function (this: Environment, source: string) {
        const parsed = parse.call(this, source)
        return new Proxy(parsed, {
            apply() { executions++; throw new Error("Unexpected expression execution") },
            get(target, prop) {
                if (prop === "check") return () => { checks++; return target.check() }
                return Reflect.get(target, prop)
            },
        })
    })
    const first = valid('v1.contains("a") ? "A" : v1')
    const second = valid('v1.contains("a") ? "A" : v1')
    assert.notEqual(first.id, second.id)
    invalid('isEmpty(v1) ? "private-data" : isEmpty(v1)')
    invalid('"constant".contains("a") ? "private-data" : v1')
    assert.equal(checks, 4)
    assert.equal(executions, 0)
})

test("the stored tree preserves logical order, operator precedence, exact characters and large numeric text", () => {
    const plain = matches('v1 == "9007199254740993" || v1.startsWith("A") && v1.endsWith("!") ? "有效" : v1',
        ["9007199254740993", "A!"], ["9007199254740992", "A", "a!", "A! ", null])
    assert.equal(plain.when.op, "any")
    matches('(v1 == "B" || v1.startsWith("A")) && v1.endsWith("!") ? "x" : v1', ["A!"], ["B", "B!"])
    const chain = matches('isEmpty(v1) || v1.contains("[.]") || v1 == "0" ? "x" : v1',
        [null, "", "a[.]b", "0"], ["a.b", false, 0, " "])
    assert.ok("items" in chain.when && chain.when.items.length === 3)
    const literal = 'a"\\?::()|||,()字'
    const rule = matches("v1 == " + JSON.stringify(literal) + ' ? "<b>文字</b>" : v1', [literal], ["a", "字"])
    assert.equal(rule.then.value, "<b>文字</b>")
})

test("ASCII helpers and single separators compile to bounded shared operations", () => {
    const email = matches('emailDomain(v1,"Example.test") ? "-" : v1', ["local@EXAMPLE.test"],
        ["@example.test", "a@@example.test", "a@sub.example.test", "a@example.test ", "a@example.test.extra", null, 0])
    assert.deepEqual(email.when, { op: "text.eq", input: { op: "text.afterOnce", input: { op: "cell" }, separator: "@" },
        expected: "Example.test", case: "asciiInsensitive" })
    matches('asciiEq(v1,"ÄZ") ? "x" : v1', ["Äz"], ["äz", " Äz"])
    matches('asciiStartsWith(v1,"Ab") ? "x" : v1', ["abc"], ["cab"])
    matches('asciiEndsWith(v1,"Ab") ? "x" : v1', ["xAB"], ["abc"])
    matches('asciiContains(afterOnce(v1,"😀"),"a") ? "x" : v1', ["z😀xAx"], ["z😀x😀A", "A😀x", "😀a"])
    matches('afterOnce(v1,"|").contains("X") ? "x" : v1', ["head|DX"], ["X|x", "X", "X|"])
    matches("afterOnce(v1, ':') == '精确' ? '-' : v1", ["x:精确"], [":精确", "a:精确:精确", "x:精确 "])
})

test("the translator rejects every unsupported branch, role, argument and raw data path", () => {
    for (const input of [
        "", "v1", 'v1 == "x"', 'v1 == "x" ? "A" : "B"', 'v1 == "x" ? v1 : v1',
        'v1 == "x" ? "A" : afterOnce(v1, ".")', 'v1 == "x" ? "A" : (v1 == "y" ? "B" : v1)',
        'v1 == "x" ? "A" : secretLabel', 'v1 == "x" ? "A" : v1 + "B"', 'v1 == "x" ? " " : v1',
        'v1 == "x" ? "a\\nb" : v1', 'v1 == "x" ? "private-data" : v1 // comment',
    ]) invalid(input)
    for (const condition of [
        'v2 == "value"', 'v1.field == "x"', 'v1["name"] == "x"', 'v1 == v1', '"x" == v1', 'v1 == ""',
        'v1 == 9007199254740993', 'v1 == 1.23', 'v1 == null', '"literal".startsWith("A")', 'v1.endsWith(v1)',
        'v1.contains("a" + "b")', 'v1.contains("")', 'v1.startsWith("x", "y")', 'v1.contains(afterOnce(v1, "."))',
        'v1.matches("x")', 'v1.size() == 1', 'v1 in ["a"]', '{"tag":v1}.tag == "x"', 'v1 == b"raw"', 'v1 == r"raw"',
        'asciiEq("text", "X")', 'asciiEq(v1, v1)', 'isEmpty(afterOnce(v1, "@"))', 'isEmpty(v1, v1)',
        'emailDomain(v1, "@example.test")', 'emailDomain(v1, "example.test ")', 'emailDomain(v1, "a/b")',
        'emailDomain(afterOnce(v1, ":"), "test")', 'afterOnce(v1, "..") == "x"', 'afterOnce(afterOnce(v1, "@"), ".") == "x"',
        'isEmpty(v1) || v1.contains(v1)', 'isEmpty(v1) && v1.startsWith("x").contains("x")',
    ]) invalid(condition + ' ? "private-data" : v1')
})

test("the byte and recursion guards run before parsing and rule limits apply after conversion", (t) => {
    const parser = t.mock.method(Environment.prototype, "parse")
    const expression = 'v1 == "文" ? "字" : v1'
    const atLimit = expression + " ".repeat(2048 - Buffer.byteLength(expression))
    for (const input of [atLimit + " ", "(".repeat(512) + "v1" + ")".repeat(512), "!".repeat(2000) + "v1",
        "-".repeat(2000) + "v1", "v1 ? ".repeat(128) + "v1", "v1[".repeat(256)]) invalid(input)
    assert.equal(parser.mock.callCount(), 0)
    valid(atLimit)
    valid('v1 == "' + "😀".repeat(256) + '" ? "x" : v1')
    invalid('v1 == "' + "😀".repeat(257) + '" ? "x" : v1')
    valid(Array(15).fill("isEmpty(v1)").join(" || ") + ' ? "x" : v1')
    invalid(Array(16).fill("isEmpty(v1)").join(" || ") + ' ? "x" : v1')
    invalid(Array(64).fill("isEmpty(v1)").join(" || ") + ' ? "x" : v1')
})

test("syntax, type, and translation errors report bounded 1-based Unicode coordinates without the input text", () => {
    const unknown = invalid('isEmpty(v1) ?\r\n  "😀" : secretLabel')
    assert.deepEqual([unknown.line, unknown.column], [2, 9])
    const dynamic = invalid('isEmpty(v1) ||\n  v1.contains(v1) ? "private-data" : v1')
    assert.deepEqual([dynamic.line, dynamic.column], [2, 15])
    const syntax = invalid('v1 == "private-data" ?\n  "secretLabel')
    assert.deepEqual([syntax.line, syntax.column], [2, 3])
    const type = invalid('isEmpty(v1) ||\n  isEmpty(isEmpty(v1)) ? "private-data" : v1')
    assert.equal(type.line, 2)
})
