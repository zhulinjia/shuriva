import assert from "node:assert/strict"
import { test } from "node:test"
import { copySelectedText } from "../../src/components/workspace-blocks/table/selection/copy-text.js"
import { fieldLabels, filterLabel } from "../../src/components/workspace-blocks/shared/control-values.js"
import { ruleLabel } from "../../src/components/workspace-blocks/table/filters/rules.js"
import type { DisplayPage } from "../../src/components/workspace-blocks/table/cells/display-page.js"

const field = "source"
const rows = [{ source: "code" }, { source: "code" }]
const page = { fields: [field], columns: [{ field }], rows }

test("filter chips and copy share a page of labels without changing filter parameters", () => {
    const decisions: DisplayPage = new Map([[field, rows.map(() => ({ kind: "text", value: "示例" }))]])
    const labels = fieldLabels(field, rows, decisions)
    const rule = { field, operator: "eq" as const, values: ["code"] }
    assert.equal(ruleLabel(rule, { field, labels }), "source 等于 示例")
    assert.deepEqual(rule.values, ["code"])
    assert.deepEqual(copySelectedText({ ...page, decisions }, [0, 1]), { text: "source\n示例\n示例" })
    assert.equal(filterLabel(undefined, "code"), "code")
    assert.equal(filterLabel(labels, "absent"), "当前页无对应显示")
    assert.equal(filterLabel(fieldLabels(field, rows, new Map([[field, [
        { kind: "text", value: "A" }, { kind: "text", value: "B" },
    ]]])), "code"), "显示不一致")
})

test("partial, failed, and expired snapshots do not release raw labels or copied values", () => {
    for (const values of [[], [{ kind: "error" as const }], [{ kind: "text" as const, value: "stale", deadline: 0 }]]) {
        const decisions: DisplayPage = new Map([[field, values]])
        assert.ok("error" in copySelectedText({ ...page, decisions }, [0, 1]))
        const labels = fieldLabels(field, rows, decisions)
        assert.doesNotMatch(filterLabel(labels, "code"), /code|stale/)
    }
})
