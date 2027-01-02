import assert from "node:assert/strict"
import { test } from "node:test"
import { appendRule, cellRules, queryError, type Where } from "../../src/components/workspace-blocks/table/filters/rules.js"

test("cell filters use the typed value and only offer supported comparisons", () => {
    const field = "value"
    for (const value of ["", 0, false, "009"]) {
        assert.deepEqual(cellRules(field, value), [
            { field, operator: "eq", exact: true, values: [value] },
            { field, operator: "ne", values: [value] },
        ])
    }
    assert.deepEqual(cellRules(field, null), [{ field, operator: "isNull" }, { field, operator: "notNull" }])
    for (const value of [[], {}, Infinity, 2 ** 53, "a".repeat(4001)]) assert.deepEqual(cellRules(field, value), [])
    for (const hint of [{ field, date: true }, { field, equalityOnly: true }] as const) {
        const [rule, exclude] = cellRules(field, "2026-01-01 10:30:00", hint)
        assert.equal(rule?.exact, true)
        assert.equal(exclude, undefined)
    }
})

test("cell filtering narrows existing conditions, preserves NULLs on exclusion and honors the query budget", () => {
    const [equal, exclude] = cellRules("name", "Alpha")
    const where: Where = { join: "or", groups: ["a", "b"].map(status => ({
        join: "and", rules: [{ field: "status", operator: "eq", values: [status] }],
    })) }
    const next = appendRule(where, exclude!)
    assert.deepEqual(next, { join: "and", groups: [
        { join: "or", rules: where.groups.flatMap(group => group.rules) },
        { join: "or", rules: [exclude, { field: "name", operator: "isNull" }] },
    ] })
    assert.equal(queryError({ where: next }, 16), undefined)
    assert.match(queryError({ where: next }, 17) ?? "", /20/)
    where.groups[0]!.rules.push(equal!)
    assert.equal(appendRule(where, equal!), undefined)
})
