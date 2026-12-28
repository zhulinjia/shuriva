import assert from "node:assert/strict"
import { names, openRecordViews } from "./record-view-fixture.js"

async function retainedCards(page, cards) {
    const area = page.getByRole("region", { name: "paginated", exact: true })
    const titles = cards.locator("article strong")
    await cards.getByText("Atlas", { exact: true }).waitFor()
    assert.deepEqual(await titles.allTextContents(), ["Atlas", "Birch"])
    const first = cards.getByRole("checkbox", { name: "选择第 1 行", exact: true })
    await first.click()
    assert.ok(await first.isChecked())
    const release = Promise.withResolvers()
    const path = "**/api/workspaces/*/query"
    const next = request => request.url().endsWith("/query") && request.method() === "POST" &&
        request.postDataJSON().componentId === "paginated" && request.postDataJSON().params?.offset === 2
    const delay = async route => {
        if (next(route.request())) await release.promise
        await route.continue()
    }
    await page.route(path, delay)
    try {
        await Promise.all([
            page.waitForRequest(next),
            area.getByRole("button", { name: "下一页", exact: true }).click(),
        ])
        await area.locator("[data-record-view=cards][inert]").waitFor()
        assert.deepEqual(await titles.allTextContents(), ["Atlas", "Birch"])
        assert.equal(await area.getByText(/本页已选/).count(), 0)
        // A disabled checkbox alone would leave other row actions clickable.
        // Check browser hit-testing of the whole card while the real read is held.
        const previous = titles.first()
        await previous.scrollIntoViewIfNeeded()
        assert.ok(await previous.evaluate(node => {
            const box = node.getBoundingClientRect()
            const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)
            return hit && !node.closest("article").contains(hit)
        }))
    } finally {
        release.resolve()
    }
    await cards.getByText("Cedar", { exact: true }).waitFor()
    await page.unroute(path, delay)
    assert.deepEqual(await titles.allTextContents(), ["Cedar", "Delta"])
    assert.equal(await cards.getAttribute("inert"), null)
    assert.equal(await first.isChecked(), false)
    await first.click()
    assert.ok(await first.isChecked())
    await area.getByText(/本页已选 1 \/ 2 行/).waitFor()
}

export default async function workspaceRecords(page, origin) {
    const titleField = "name"
    const tree = { kind: "tree", titleField, idField: "id", parentField: "parent_id" }
    const { view, read, table, hidden, finish } = await openRecordViews(page, origin, {
        list: { kind: "list", titleField },
        cards: { kind: "cards", titleField },
        timeline: { kind: "timeline", titleField, dateField: "planned" },
        tree,
        unavailable: { kind: "cards", titleField: "note" },
        paginated: { kind: "cards", titleField },
    }, [
        { kind: "list", titleField: "internal" },
        { kind: "timeline", titleField, dateField: "internal" },
        { ...tree, parentField: "id" },
    ], {
        paginated: { query: { fields: ["id", "name"], limit: 2, sql: "SELECT id, name FROM tasks ORDER BY id", identity: "id" } },
    })
    for (const id of ["list", "cards", "timeline", "tree"]) {
        const content = await read(id)
        const titles = await view(id).locator("article strong").allTextContents()
        assert.deepEqual(titles.sort(), [...names].sort(), id + " must display each record once")
        if (id === "timeline") {
            const entry = view(id).getByRole("listitem").filter({ hasText: "Atlas" })
            assert.match(await entry.innerText(), /2026-06-03/)
        }
        if (id === "tree") {
            assert.match(content, /层级异常/)
            const branch = view(id).getByRole("listitem").filter({ hasText: "Atlas" })
            assert.deepEqual(await branch.locator("ul article strong").allTextContents(), ["Birch", "Flora"])
            await branch.locator("summary").click()
            await view(id).getByText("Birch", { exact: true }).waitFor({ state: "hidden" })
            assert.equal(await view(id).getByText("Atlas", { exact: true }).isVisible(), true)
            await branch.locator("summary").click()
            await view(id).getByText("Birch", { exact: true }).waitFor()
        }
        await table(id)
    }
    await hidden("unavailable")
    await table("unavailable")
    await retainedCards(page, view("paginated"))
    await finish()
}
