import assert from "node:assert/strict"
import { test } from "node:test"
import { WORKSPACE_QUERY_OFFSET_LIMIT } from "../../shared/schemas/workspace.js"
import { pageNumbers, parsePageNumber, tablePages } from "../../src/components/workspace-blocks/table/page-numbers.js"

test("pagination distinguishes pending totals, empty data and a partial final page", () => {
    assert.equal(tablePages(0, 50).pages, undefined)
    assert.equal(tablePages(0, 50, 0).pages, 0)
    assert.equal(tablePages(0, 50, 50).pages, 1)
    assert.equal(tablePages(50, 50, 51).pages, 2)
    assert.equal(tablePages(1250, 50, 1256).current, 26)
    assert.equal(tablePages(1250, 50, 1256).pages, 26)
    assert.equal(tablePages(0, 200, 1256).pages, 7)
})

test("page shortcuts show both ends, the current page and its neighbors in at most seven slots", () => {
    assert.deepEqual(pageNumbers(1, 0), [])
    assert.deepEqual(pageNumbers(1, 4), [1, 2, 3, 4])
    assert.deepEqual(pageNumbers(1, 26), [1, 2, 3, 4, 5, "after", 26])
    assert.deepEqual(pageNumbers(10, 26), [1, "before", 9, 10, 11, "after", 26])
    assert.deepEqual(pageNumbers(26, 26), [1, "before", 22, 23, 24, 25, 26])
    for (const pages of [1, 7, 8, 9, 10, 99, 1_000_001, Number.MAX_SAFE_INTEGER]) {
        for (const current of [1, Math.ceil(pages / 2), pages]) {
            const items = pageNumbers(current, pages)
            assert.ok(items.length <= 7)
            assert.equal(new Set(items).size, items.length)
            assert.equal(items[0], 1)
            assert.equal(items.at(-1), pages)
            assert.ok(items.includes(current))
            if (current > 1) assert.ok(items.includes(current - 1))
            if (current < pages) assert.ok(items.includes(current + 1))
        }
    }
})

test("jump rejects invalid forms and respects both the total and the permitted query offset", () => {
    assert.equal(parsePageNumber(" 26 ", 26), 26)
    assert.equal(parsePageNumber("01", 26), 1)
    for (const input of ["", "0", "-1", "+1", "2.5", "1e1", "0x10", "2 1", "27", "1页"]) {
        assert.equal(parsePageNumber(input, 26), undefined)
    }
    for (const limit of [1, 3, 11, 50, 200]) {
        const { maxPage, pages } = tablePages(0, limit, Number.MAX_SAFE_INTEGER)
        assert.ok(pages! > maxPage)
        assert.ok((maxPage - 1) * limit <= WORKSPACE_QUERY_OFFSET_LIMIT)
        assert.ok(maxPage * limit > WORKSPACE_QUERY_OFFSET_LIMIT)
        assert.equal(parsePageNumber(String(maxPage), maxPage), maxPage)
        assert.equal(parsePageNumber(String(maxPage + 1), maxPage), undefined)
    }
})
