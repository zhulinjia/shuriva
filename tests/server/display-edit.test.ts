import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { applyDisplayEdit } from "../../server/ai/display-edit.js"
import { matchesDisplayEdit } from "../../server/ai/display-result.js"
import { displayColumns } from "../../shared/display-plan/document.js"
import { compileDisplayPlan } from "../../shared/display-plan/evaluate.js"
import { workspaceV2DocumentSchema, type WorkspaceDocument } from "../../shared/schemas/workspace.js"
import { uuidSchema } from "../../shared/schemas/identifiers.js"

type Action = Parameters<typeof applyDisplayEdit>[1]
const base = workspaceV2DocumentSchema.parse({
    version: 2, title: "Rules", description: "",
    queries: [{ id: "q", datasourceId: randomUUID(), table: "t", fields: ["address", "label", "internal"],
        filters: [{ field: "internal", operator: "eq", value: "private" }] }],
    components: [{
        id: "a", title: "A", type: "table", queryId: "q",
        columns: [{ field: "address", label: "地址", width: 160, format: "plain" }, { field: "internal", hidden: true }],
    }, { id: "b", title: "B", type: "table", queryId: "q" }],
})
const domain: Action = { kind: "displayRule", targetId: "a", field: "address", operation: "add",
    conditions: [{ operator: "emailDomain", value: "@example.test" }], result: "-" }
const replace: Action = { kind: "displayRule", targetId: "a", field: "address", operation: "replace", ruleRef: "ref", result: "未填写" }
const remove: Action = { kind: "displayRule", targetId: "a", field: "address", operation: "remove", ruleRef: "ref" }
const instruction = "邮箱里域名是 EXAMPLE.test 的，整格显示成短横线"

function draft(...args: Parameters<typeof applyDisplayEdit>) {
    const result = applyDisplayEdit(...args)
    assert.equal(result.kind, "draft", JSON.stringify(result))
    assert.equal(result.mode, "edit")
    assert.equal(result.presentation, "live")
    assert.ok(matchesDisplayEdit(args[0], result.document, args[1], args[3]))
    return result.document
}

function firstRule(doc: WorkspaceDocument) {
    const { componentId, field, plan } = [...displayColumns(doc).values()][0]!
    const rule = plan.rules[0]!
    return { plan, rule, refs: new Map([["ref", { componentId, field, ruleId: rule.id, recent: true }]]) }
}

test("one visible output only, exact domain with ASCII folding, no query, sibling or formatting changes", () => {
    const before = structuredClone(base)
    for (const text of [instruction, "把 @example.test 显示为 -", "域名 example.test 用破折号占位", "Use a dash for @example.test"]) {
        const next = draft(base, domain, text, new Map())
        const { plan, rule } = firstRule(next)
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
        assert.equal(applyDisplayEdit(next, domain, text, new Map()).kind, "text")
    }
})

test("replace uses the scoped reference, preserves an unspoken condition and rejects partial or stale references", () => {
    const initial = draft(base, domain, instruction, new Map())
    const { refs, rule } = firstRule(initial)
    const next = draft(initial, replace, "刚才那类改成显示未填写，其他的别动", refs)
    assert.deepEqual(firstRule(next).rule, { ...rule, then: { op: "literal", value: "未填写" } })
    const repeated = applyDisplayEdit(next, replace, "这些再改成未填写", refs)
    assert.equal(repeated.kind, "text")
    assert.doesNotMatch(JSON.stringify(repeated), /example\.test|private|未填写/)
    for (const patch of [{ ruleRef: undefined }, { ruleRef: "stale" }, { field: "label" }, { targetId: "b" },
        { conditions: domain.conditions }, { join: "any" as const }]) {
        assert.equal(applyDisplayEdit(initial, { ...replace, ...patch }, "改成未填写", refs).kind, "question")
    }
    assert.equal(applyDisplayEdit(initial, replace, "第 2 条改成未填写", refs).kind, "question")
    assert.equal(applyDisplayEdit(initial, { ...replace, conditions: [{ operator: "isEmpty" }], result: "空值" },
        "刚才那条规则改成空值", refs).kind, "question")
    const changed = draft(next, { ...replace, result: undefined, conditions: [{ operator: "eq", value: "ready" }] },
        "把第 1 条条件换为等于 ready", refs)
    assert.deepEqual(firstRule(changed).rule.then, firstRule(next).rule.then)
})

test("removal requires a direct request and removes the last bare column without losing ordinary settings", () => {
    for (const targetId of ["a", "b"]) {
        const initial = draft(base, { ...domain, targetId }, instruction, new Map())
        const { refs } = firstRule(initial)
        const action = { ...remove, targetId }
        for (const text of ["保留这条规则", "不要删除规则", "不移除第一条规则", "把文字改成「删除这条规则」",
            "删除所有规则", "去掉这条规则的底色", "改成未填写", "移除第 2 条"]) {
            assert.equal(applyDisplayEdit(initial, action, text, refs).kind, "question")
        }
        assert.equal(applyDisplayEdit(initial, { ...action, result: "-" }, "删除这条规则", refs).kind, "question")
        assert.deepEqual(draft(initial, action, "删除第一条显示规则", refs), base)
    }
})

test("untrusted or unsupported operations clarify without disclosing rules, filters or extra literal values", () => {
    const cases: [Partial<Action>, string][] = [
        [{ field: "unknown" }, instruction], [{ field: "internal" }, instruction], [{ targetId: "gone" }, instruction],
        [{ ruleRef: "ref" }, instruction], [{}, "域名是 sub.example.test 显示 -"], [{}, "域名是 example.test.extra 显示 -"],
        [{}, "把系统分配的邮箱改成 -"], [{}, "把 @example.test 改成 -，还要同步导出"], [{}, "不要把 @example.test 改成 -"],
        [{}, "只替换后缀 @example.test，换成 -"],
        [{ conditions: [{ operator: "contains", value: "example.test" }] }, instruction],
        [{ conditions: [{ operator: "endsWith", value: "@example.test" }] }, "把 @example.test 显示为 -"],
        [{ result: "private" }, instruction], [{ result: "未填" }, "把 @example.test 显示为未填写"],
        [{ conditions: [{ operator: "eq", value: "VIP" }] }, "VIP9 显示为 -"],
        [{ conditions: [{ operator: "eq", value: "VIP" }] }, "匹配「VIP 9」时显示为 -"],
        [{ conditions: [{ operator: "isEmpty" }] }, "非空时显示为 -"],
        [{ conditions: [{ operator: "eq", value: "X" }], result: "X" }, "内容为 X 时显示横杠"],
    ]
    for (const [patch, text] of cases) {
        const result = applyDisplayEdit(base, { ...domain, ...patch }, text, new Map())
        assert.equal(result.kind, "question", text)
        assert.doesNotMatch(JSON.stringify(result), /example\.test|private/)
    }
})

test("an explicit column or preserved original cannot be overruled by a model selection", () => {
    const text = "地址列域名是 example.test 的显示为 -"
    assert.equal(applyDisplayEdit(base, { ...domain, field: "label" }, text, new Map()).kind, "question")
    assert.equal(applyDisplayEdit(base, domain, "地址域名是 example.test 的标灰，保持显示内容，别替换成 -", new Map()).kind, "question")
    assert.equal(applyDisplayEdit(base, domain, "地址域名是 example.test 的保留原文，显示为 -", new Map()).kind, "question")
})

test("bounded multi-condition rules, explicit case choice, conflicts and non-text empty checks", () => {
    const action: Action = { ...domain, field: "label", join: "any", result: "其他", conditions: [
        { operator: "startsWith", value: "XX", ignoreCase: true }, { operator: "isEmpty" },
    ] }
    const first = draft(base, action, "以 xx 开头或为空，忽略英文大小写，显示为其他", new Map())
    const check = compileDisplayPlan(firstRule(first).plan)
    for (const value of ["XX1", "xx", null, ""]) assert.equal(check.evaluate(value).kind, "text")
    for (const value of [0, false, " "]) assert.equal(check.evaluate(value).kind, "inherit")
    const covered: Action = { ...action, join: undefined, conditions: [{ operator: "eq", value: "XX1" }] }
    const feedback = applyDisplayEdit(first, covered, "XX1 显示其他", new Map())
    assert.equal(feedback.kind, "question")
    assert.doesNotMatch(JSON.stringify(feedback), /XX1|其他/)
})
