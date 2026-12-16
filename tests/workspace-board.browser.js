import assert from "node:assert/strict"
import { names, openRecordViews } from "./record-view-fixture.js"

export default async function workspaceBoard(page, origin) {
    const kanban = { kind: "kanban", titleField: "name", groupField: "stage" }
    const calendar = { kind: "calendar", titleField: "name", dateField: "planned" }
    const { view, read, hidden, table, checkSelectionReset, finish } = await openRecordViews(page, origin, {
        kanban, calendar,
        hiddenGroup: { ...kanban, groupField: "note" },
        hiddenDate: { ...calendar, dateField: "note" },
    }, [
        { ...kanban, groupField: "internal" },
        { ...calendar, dateField: "internal" },
    ])

    async function groups(id, expected) {
        const content = await read(id)
        for (const name of names) assert.equal(content.split(name).length - 1, 1, name + " should appear once")
        for (const [key, members] of Object.entries(expected)) {
            const group = view(id).locator('[data-record-group="' + key + '"]')
            const text = await group.innerText()
            assert.deepEqual(names.filter(name => text.includes(name)), members, "Wrong records in " + key)
        }
    }
    await groups("kanban", { Open: ["Atlas", "Cedar", "Ember"], Done: ["Birch", "Delta", "Flora"] })
    await groups("calendar", {
        "2026-06-01": ["Birch", "Delta"],
        "2026-06-02": ["Cedar", "Flora"],
        "2026-06-03": ["Atlas", "Ember"],
    })
    await hidden("hiddenGroup")
    await hidden("hiddenDate")
    const board = view("kanban")
    const check = name => board.locator("article").filter({ hasText: name }).getByRole("checkbox")
    await check("Atlas").click()
    await check("Cedar").click({ modifiers: ["Shift"] })
    assert.equal(await check("Birch").isChecked(), false)
    assert.equal(await check("Atlas").isChecked(), true)
    assert.equal(await check("Cedar").isChecked(), true)
    await table("kanban")
    await table("calendar")
    await checkSelectionReset("calendar")
    await finish()
}
