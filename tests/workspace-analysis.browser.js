import assert from "node:assert/strict"
import { names, openRecordViews } from "./record-view-fixture.js"

export default async function workspaceAnalysis(page, origin) {
    const grouped = {
        fields: ["team", "stage", "total"], sql: "SELECT team, stage, SUM(amount) AS total FROM tasks GROUP BY team, stage",
        annotations: { dimensions: ["team", "stage"], measures: [{ fn: "sum", field: "amount", as: "total" }] },
    }
    const pivot = { kind: "pivot", rowField: "team", columnField: "stage", valueField: "total" }
    const insight = { kind: "insight", valueField: "amount" }
    const above = { kind: "alert", valueField: "amount", operator: "gt", threshold: 42 }
    const below = { ...above, operator: "lt", threshold: 31 }
    // Only North/Open and South/Done remain, so no intersection repeats even when one axis collides.
    const sparse = { ...grouped, sql: "SELECT team, stage, SUM(amount) AS total FROM tasks WHERE amount < :max GROUP BY team, stage",
        parameters: { max: 30 } }
    const alias = (field, values) => [{ field, dictionary: values.map(value => ({ value, label: "相同标签" })) }]
    const mapped = {
        query: { fields: ["id", "name", "amount"], sql: "SELECT id, name, amount FROM tasks", identity: "id" },
        columns: [{ field: "amount", format: "dictionary",
            dictionary: [11, 31, 42, 58, 75].map(value => ({ value, label: "分级展示" })) }],
    }
    const { view, read, table, checkSelectionReset, finish } = await openRecordViews(page, origin, {
        pivot, insight, above, below, sameRows: pivot, sameColumns: pivot,
    }, [
        // All three fields exist in the raw query, but a pivot requires a server-side grouped aggregate.
        { ...pivot, valueField: "amount" },
        { ...insight, valueField: "internal" },
        { ...above, valueField: "internal" },
    ], {
        pivot: { query: grouped },
        insight: mapped,
        above: mapped,
        sameRows: { query: sparse, columns: alias("team", ["North", "South"]) },
        sameColumns: { query: sparse, columns: alias("stage", ["Open", "Done"]) },
    })

    await read("pivot")
    const matrix = await view("pivot").locator("tr").evaluateAll(rows =>
        rows.map(row => [...row.cells].map(cell => cell.innerText.trim())))
    assert.equal(matrix.length, 3)
    const [header, ...data] = matrix
    // Check intersections by their actual labels, independent of the database's output ordering.
    for (const [team, expected] of Object.entries({ North: { Open: 69, Done: 42 }, South: { Open: 31, Done: 98 } })) {
        const row = data.find(cells => cells[0] === team)
        assert.ok(row, "Missing pivot row " + team)
        for (const [stage, total] of Object.entries(expected)) {
            assert.equal(row[header.indexOf(stage)], String(total), team + " / " + stage)
        }
    }
    for (const id of ["sameRows", "sameColumns"]) {
        assert.match(await read(id), /分组标签重复或不可用/)
        assert.equal(await view(id).getByRole("table").count(), 0)
    }
    const insights = await read("insight")
    assert.match(insights, /最小值\s*11(?:\.0+)?\b/)
    assert.match(insights, /最大值\s*75(?:\.0+)?\b/)
    assert.match(insights, /平均值\s*40(?:\.0+)?\b/)
    // Equality must not satisfy either strict threshold. Switching back must restore all records.
    for (const [id, hits] of [["above", ["Ember", "Flora"]], ["below", ["Atlas", "Birch"]]]) {
        const text = await read(id)
        assert.deepEqual(names.filter(name => text.includes(name)), hits)
        if (id === "above") {
            assert.match(text, /高于 42/)
            assert.match(text, /分级展示/)
        }
        await table(id, "Delta")
        await checkSelectionReset(id)
    }
    await table("insight")
    await table("pivot", "69")
    await finish()
}
