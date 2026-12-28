import assert from "node:assert/strict"
import test from "node:test"
import { changedBindingQueries } from "../../server/workspaces/bindings.js"
import { transformAllowed, type TransformSpec } from "../../shared/schemas/browser-transform.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { projectSeries, type Chart } from "../../src/components/workspace-blocks/chart/series.js"
import { extent, navigatePoint, portions, sector } from "../../src/components/workspace-blocks/chart/special-geometry.js"
import { createFixture, WRITE_HEADERS } from "./fixture.js"

test("pie and donut shares exclude missing values, retain zeros, and never represent a truncated page as a whole", () => {
    const chart = portions([4, 1, null, 0], false)
    assert.equal(chart.missing, 1)
    assert.deepEqual(chart.slices?.map((item) => item.fraction), [0.8, 0.2, null, 0])
    assert.equal(chart.slices?.[3]?.end, 1)
    assert.equal(portions([4, 1], true).slices, undefined)
    assert.equal(portions([0, 0, null], false).slices, undefined)
    assert.equal(portions([1, -1], false).slices, undefined)
    assert.equal(portions([1, NaN], false).slices, undefined)
    assert.equal(portions([Number.MAX_VALUE, Number.MAX_VALUE], false).slices?.[0]?.fraction, 0.5)
    assert.equal(sector(0.5, 0.5, false), "")
    assert.equal(sector(0, 1, false).match(/A48,48/g)?.length, 2)
    assert.equal(sector(0, 1, true).match(/A30,30/g)?.length, 2)
})

test("scatter coordinates preserve zero and negative numbers, use the midpoint for a constant axis and skip nonnumeric X", () => {
    const chart: Chart = { id: "c", title: "散点", queryId: "q", type: "chart", chartType: "scatter", xField: "x", yField: "y" }
    const result = projectSeries(chart, [{ x: "-2.5", y: 9 }, { x: 0, y: 7 }, { x: null, y: 1 }, { x: "oops", y: 2 }])
    assert.deepEqual(result.slots.map(({ x }) => x), [-2.5, 0, undefined, undefined])
    const constant = extent([7, 7])
    assert.deepEqual(constant.ticks, [7])
    assert.equal(constant.position(7), 0.5)
    const extreme = extent([-Number.MAX_VALUE, Number.MAX_VALUE])
    assert.deepEqual(extreme.ticks.map(extreme.position), [0, 0.5, 1])
})

test("heatmap keyboard navigation moves between series without collapsing missing cells", () => {
    const chart: Chart = { id: "c", title: "热力", queryId: "q", type: "chart", chartType: "heatmap", xField: "x", yField: "y", splitBy: "g" }
    const result = projectSeries(chart, [{ x: "a", g: "I", y: 2 }, { x: "a", g: "II", y: 3 }, { x: "b", g: "II", y: 0 }])
    assert.deepEqual(result.slots[1]?.values, [null, 0])
    assert.equal(navigatePoint("ArrowRight", 0, 4, 2), 1)
    assert.equal(navigatePoint("ArrowDown", 1, 4, 2), 3)
    assert.equal(navigatePoint("ArrowDown", 3, 4, 2), 3)
    assert.equal(navigatePoint("ArrowUp", 2, 4, 2), 0)
    assert.equal(navigatePoint("End", 1, 4, 2), 3)
    assert.equal(navigatePoint("Home", 1, 4, 2), 0)
})

test("switching a saved chart to scatter rechecks X against the database, and does not grant an X display script", async (t) => {
    const { app, login, createSource, createSqliteFile } = await createFixture(t)
    const cookie = await login()
    const datasourceId = await createSource(cookie, "Records", createSqliteFile("active", ["1", "2"]))
    const headers = { ...WRITE_HEADERS, cookie }
    const root = "/api/workspaces"
    const document = (chartType: string) => workspaceDocumentSchema.parse({
        version: 2, title: "统计", components: [{ id: "chart", queryId: "q", type: "chart", chartType, title: "分布", xField: "name", yField: "id" }],
        queries: [{
            id: "q",
            datasourceId,
            table: "records",
            fields: ["name", "id"],
            operation: { id: "data.query", version: 2 } as const,
            sql: "SELECT name, id FROM records",
            identity: "id",
        }],
    })
    const original = document("bar")
    const scatter = document("scatter")
    assert.deepEqual(changedBindingQueries(document("pie"), original), new Set())
    assert.deepEqual(changedBindingQueries(scatter, original), new Set(["q"]))
    const saved = await app.inject({ method: "POST", url: root, headers, payload: original })
    assert.equal(saved.statusCode, 201, saved.body)
    const { revision, id } = saved.json()
    const rejected = await app.inject({
        method: "PUT", url: root + "/" + id, headers, payload: { document: scatter, revision },
    })
    assert.equal(rejected.statusCode, 400, rejected.body)
    assert.equal(rejected.json().code, "workspace_invalid_chart_binding")
    const valid = {
        ...scatter, components: [{ ...scatter.components[0], xField: "id", yField: "count" }],
        queries: [{ ...scatter.queries[0], fields: ["id", "count"], identity: undefined,
            sql: 'SELECT id, COUNT(name) AS "count" FROM records GROUP BY id' }],
    }
    const accepted = await app.inject({
        method: "PUT", url: root + "/" + id, headers, payload: { document: valid, revision },
    })
    assert.equal(accepted.statusCode, 200, accepted.body)
    const transform: TransformSpec = {
        version: 1, kind: "browser-js", scope: "value", target: "name", output: "text",
    }
    assert.equal(transformAllowed(original.components[0]!, original.queries[0]!, transform), true)
    assert.equal(transformAllowed(scatter.components[0]!, scatter.queries[0]!, transform), false)
})
