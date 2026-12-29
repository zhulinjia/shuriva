import assert from "node:assert/strict"
import { editor, headers, runTransformScenario } from "./transform-editor.js"

export const namedFields = ["状态 标签", "id", "name", "index", "a", "b", "c", "d", "e", "f"]

// Only the fixture's disposable SQLite database is used. Script edits and guest execution go through the UI.
async function setup(page, origin, source, extra) {
    const post = (path, data) => page.request.post(origin + "/api/" + path, { data, headers: { ...headers, origin } })
    const response = await post("workspaces", {
        title: "组件脚本验收", version: 2, queries: [{
            id: "q",
            datasourceId: source.id,
            table: "records",
            fields: ["id", "name", "status"],
            operation: { id: "data.query", version: 2 },
            sql: "SELECT id, name, status FROM records ORDER BY id ASC",
            identity: "id",
        }, {
            id: "named", datasourceId: source.id, table: "named_rows", fields: namedFields,
            operation: { id: "data.query", version: 2 }, identity: "id",
            sql: 'SELECT ' + namedFields.map(name => '"' + name + '"').join(", ") + ' FROM named_rows ORDER BY id',
        }],
        components: [
            ...extra,
            { id: "list", type: "table", queryId: "q", title: "处理列表" },
            { id: "other", type: "table", queryId: "q", title: "原始列表" },
            { id: "bars", type: "chart", queryId: "q", title: "编号图", chartType: "bar", xField: "name", yField: "id" },
            { id: "first", type: "metric", queryId: "q", title: "首项编号", field: "id" },
            { id: "detail", type: "detail", queryId: "q", title: "首项详情" },
            { id: "drawer", type: "detail", queryId: "q", title: "行详情", rowFrom: { componentId: "list", keyField: "id" } },
            { id: "named-list", type: "table", queryId: "named", title: "按字段名读取" },
            { id: "protected-list", type: "table", queryId: "named", title: "排除受保护列", columns: [
                { field: "a", hidden: true },
            ] },
        ],
    })
    assert.equal(response.status(), 201, await response.text())
    return response.json()
}

export function componentScenario(page, origin, exercise, extra = []) {
    return runTransformScenario(page, origin, async (page, origin, source) => {
        const initial = await setup(page, origin, source, extra)
        const endpoint = origin + "/api/workspaces/" + initial.id
        const edit = editor(page, endpoint, initial)
        await page.goto(origin + "/community?workspace=" + initial.id)
        await exercise(edit, endpoint)
    })
}
