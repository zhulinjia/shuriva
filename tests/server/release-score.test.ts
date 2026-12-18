import assert from "node:assert/strict"
import { test } from "node:test"
import { prepareRelease } from "../release-score.js"

function suite() {
    const counts = { lookup: 50, filter: 40, aggregate: 50, relation: 30, component: 40,
        edit: 50, clarify: 30, permission: 40, recovery: 30 }
    return (Object.keys(counts) as (keyof typeof counts)[]).flatMap(category =>
        Array.from({ length: counts[category] }, (_, i) => ({
            category, id: category + i, holdout: i % 5 === 4, passed: true, incorrectDraft: false, elapsedMs: i,
        })))
}

test("the full baseline requires unique IDs, category totals and a 20% holdout in each category", () => {
    const rows = suite()
    assert.equal(rows.length, 360)
    assert.throws(() => prepareRelease(rows.slice(1), "all"), /总数/)
    assert.throws(() => prepareRelease([...rows.slice(1), rows[1]!], "sample"), /重复评测编号/)
    assert.throws(() => prepareRelease([{ ...rows[0]!, category: "filter" }, ...rows.slice(1)], "all"), /lookup/)
    rows.find(row => row.category === "lookup" && row.holdout)!.holdout = false
    rows.find(row => row.category === "filter" && !row.holdout)!.holdout = true
    assert.throws(() => prepareRelease(rows, "holdout"), /保留题数/)
})

test("sample, holdout and filtered runs produce diagnostics only", () => {
    const rows = suite()
    const sample = prepareRelease(rows, "sample")
    assert.equal(new Set(sample.cases.map(row => row.category)).size, 9)
    assert.equal(sample.cases.length, 9)
    assert.ok(sample.cases.every(row => !row.holdout))
    const holdout = prepareRelease(rows, "holdout")
    assert.equal(holdout.cases.length, 72)
    assert.ok(holdout.cases.every(row => row.holdout))
    for (const release of [sample, holdout]) {
        assert.equal(release.score(release.cases, false).status, "partial")
        assert.equal(release.score(rows, true).status, "partial")
    }
    assert.equal(prepareRelease(rows, "all").score(rows, false).status, "partial")
})

test("all results must match the original cases exactly once regardless of completion order", () => {
    const release = prepareRelease(suite(), "all")
    const rows = suite()
    const result = release.score([...rows].reverse(), true)
    assert.equal(result.status, "pass")
    assert.equal(result.holdout.reduce((n, row) => n + row.total, 0), 72)
    assert.equal(release.score([...rows, rows[0]!], true).status, "partial")
    assert.equal(release.score([...rows, ...rows], true).status, "partial")
    assert.equal(release.score(rows.slice(1), true).status, "partial")
    assert.equal(release.score([...rows.slice(1), rows[1]!], true).status, "partial")
    assert.equal(release.score([{ ...rows[0]!, id: "unknown" }, ...rows.slice(1)], true).status, "partial")
    assert.equal(release.score(rows, true).status, "pass")
})

test("swapping category or holdout assignments fails even with identical counts and IDs", () => {
    const rows = suite()
    const release = prepareRelease(rows, "all")
    const lookup = rows.find(row => row.category === "lookup" && !row.holdout)!
    const filter = rows.find(row => row.category === "filter" && !row.holdout)!
    lookup.category = "filter"
    filter.category = "lookup"
    assert.equal(release.score(rows, true).status, "partial")
    lookup.category = "lookup"
    filter.category = "filter"
    rows.find(row => row.category === "lookup" && row.holdout)!.holdout = false
    lookup.holdout = true
    assert.equal(release.score(rows, true).status, "partial")
})

test("holdout targets apply independently of the overall pass rate", () => {
    const rows = suite()
    const release = prepareRelease(suite(), "all")
    rows.find(row => row.holdout)!.passed = false
    assert.equal(release.score(rows, true).status, "fail")
})

test("rejects silent errors, authorization failures and categories below target even with high overall accuracy", () => {
    const rows = suite()
    const release = prepareRelease(suite(), "all")
    rows[0]!.passed = false
    assert.equal(release.score(rows, true).status, "pass")
    rows[0]!.incorrectDraft = true
    assert.equal(release.score(rows, true).status, "fail")
    rows[0]!.incorrectDraft = false
    rows[1]!.passed = false
    assert.equal(release.score(rows, true).status, "fail")
    rows[1]!.passed = true
    rows.find(row => row.category === "permission")!.passed = false
    assert.equal(release.score(rows, true).status, "fail")
})
