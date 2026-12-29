import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import type { TransformBinding } from "../../shared/schemas/browser-transform.js"
import { isDisplayResult, type TransformValue } from "../../shared/transform-result.js"
import type { WorkspaceTableColumn } from "../../shared/schemas/workspace.js"
import { derivedLabel, chartProjection, denseBarPath } from "../../src/components/workspace-blocks/chart/chart-projection.js"
import { transformColumn, transformText } from "../../src/components/workspace-blocks/shared/transform-display.js"
import type { BlockConfig, TransformDisplay } from "../../src/components/workspace-blocks/shared/types.js"
import { cellContent, tableDecisions } from "../../src/components/workspace-blocks/table/cells/display-page.js"
import { copyCellText, copySelectedText } from "../../src/components/workspace-blocks/table/selection/copy-text.js"

function binding(target: string, output: TransformBinding["output"] = "text"): TransformBinding {
    return {
        target, output, scope: "value", version: 1, kind: "browser-js",
        id: randomUUID(), digest: "a".repeat(43), bindingFingerprint: "b".repeat(43),
    }
}
function ready(...values: (TransformValue | undefined)[]): TransformDisplay {
    return { state: "ready", values, deadline: performance.now() + 30_000 }
}

const original = "https://private.example.test/raw-record"
const fields = ["email"]
const component = { transforms: [binding("email")] }
const column: WorkspaceTableColumn = {
    field: "email", label: "邮箱",
}

test("table display, single-cell and selected-row copy prefer inert transform text to image links or dictionaries", () => {
    const rows = Array.from({ length: 4 }, () => ({ email: original }))
    const text = ["=1+1", "<b>文本</b>", null, undefined] as const
    const decisions = tableDecisions(component, { rows, transforms: new Map([["email", ready(...text)]]) })
    const page = decisions.get("email")!
    const contents = rows.map((row, index) => cellContent(row, column, page[index]))
    assert.deepEqual(contents.map((cell) => cell.kind === "text" && cell.value), ["=1+1", "<b>文本</b>", "—", "未匹配"])
    assert.deepEqual(copyCellText(rows[0]!, column, page[0]), { text: "'=1+1" })
    assert.deepEqual(copySelectedText({ fields, columns: [column], rows, decisions }, [3, 1, 0, 2]), {
        text: "邮箱\n'=1+1\n<b>文本</b>\n—\n未匹配",
    })
    assert.ok(!JSON.stringify(contents).includes(original))
    assert.equal(rows[0]?.email, original)
    // Lease expires after rendering and before keydown. Clipboard must check it again.
    const first = page[0]!
    assert.equal(first.kind, "text")
    first.deadline = 0
    assert.ok("error" in copyCellText(rows[0]!, column, page[0]))
    assert.ok("error" in copySelectedText({ fields, columns: [column], rows, decisions }, [0, 1]))
})

test("missing, paused, expired and malformed displays block both clipboard paths", () => {
    const rows = [{ email: original }]
    const states: (TransformDisplay | undefined)[] = [
        undefined, { state: "confirmation" }, { state: "pending" }, { state: "failed" }, { state: "paused" },
        { state: "ready", values: ["old"], deadline: 0 }, ready("short", "long"), ready(123),
    ]
    for (const state of states) {
        const transforms = state && new Map([["email", state]])
        const decisions = tableDecisions(component, { rows, transforms })
        const decision = decisions.get("email")?.[0]
        assert.equal(cellContent(rows[0]!, column, decision).kind, "error")
        assert.ok("error" in copyCellText(rows[0]!, column, decision))
        assert.ok("error" in copySelectedText({ fields, columns: [column], rows, decisions }, [0]))
    }
})

const chart: BlockConfig<"chart"> = {
    id: "chart", type: "chart", chartType: "line", queryId: "q", title: "趋势", xField: "day", yField: "amount",
    transforms: [binding("day"), binding("amount", "number")],
}

test("the chart uses exact script text for tooltips and keeps unmatched positions", () => {
    const rows = Array.from({ length: 4 }, () => ({ day: original, amount: 98765, other: original }))
    const day = ready("2025-06-01T08:09:10Z", "重复", undefined, "重复")
    const output = ready(1234, null, 600, undefined)
    const transforms = new Map([["day", day], ["amount", output]])
    const projected = chartProjection(chart, rows, transforms)
    assert.deepEqual(projected, { series: [
        { label: "2025-06-01T08:09:10Z", value: 98765, original: "1234" },
        { label: "重复", value: 98765, original: "—" },
        { label: "未匹配", value: 98765, original: "600" },
        { label: "重复", value: 98765, original: "未匹配" },
    ] })
    assert.doesNotMatch(JSON.stringify(projected.series.map(({ label, original }) => [label, original])), /private|98765|987\.65/)
    const blocked = chartProjection(chart, rows, new Map([["amount", { state: "failed" }]]))
    assert.ok(blocked.message)
    assert.deepEqual(blocked.series, [])
    assert.doesNotMatch(JSON.stringify(blocked), /private|98765|987\.65/)
})

test("dense bars preserve positive and negative values, empty slots and the chart origin", () => {
    const area = { x: 10, y: 8, width: 40, height: 20 }
    const points = [5, null, 0, -8].map((value) => ({ value }))
    assert.equal(denseBarPath(points, area, (value) => 18 - value), "M11,18V13h8V18ZM41,18V26h8V18Z")
    assert.equal(denseBarPath(points, area, () => undefined), "")
    assert.equal(denseBarPath(points, area, () => NaN), "")
    assert.equal(denseBarPath([], area, (value) => value), "")
})

test("ordinary charts preserve decimal tooltip text and distinguish invalid values from empty points", () => {
    const config = { ...chart, transforms: undefined }
    const regular = chartProjection(config, [{ day: "2025-06-01", amount: "1234" }])
    assert.deepEqual(regular.series[0], { label: "2025-06-01", original: "1234", value: 1234 })
    const exact = "1000000000000000.1234"
    const amounts = [exact, null, "invalid"]
    const { series } = chartProjection(config, amounts.map((amount) => ({ day: "2025-06-01", amount })))
    assert.equal(series[0]?.original, exact)
    assert.deepEqual(series.map(({ value }) => value), [Number(exact), null, undefined])
})

test("metric and detail keep final text, structured labels and numbers without a second format", () => {
    for (const [output, value, expected] of [["text", "1234", "1234"], ["number", 1234, "1234"],
        ["text", { text: "<b>=1+1</b>", tone: "gray", icon: "alert", presentation: "badge" }, "<b>=1+1</b>"]] as const) {
        const config = { transforms: [binding("amount", output)] }
        const values = new Map([["amount", ready(value)]])
        assert.equal(transformText(transformColumn(config, "amount", values, 1)!, 0), expected)
        assert.equal(transformColumn(config, "another", values, 1), undefined)
        assert.equal(transformColumn(config, "amount", values, 2)?.state, "failed")
    }
    assert.equal(transformText(transformColumn(component, "email", undefined, 1)!, 0), "正在处理…")
})

test("structured results cannot request active content, extra keys or getter execution", () => {
    for (const value of [{ text: "", href: "https://invalid" }, { text: "", icon: "script" }, { text: "", tone: "custom" },
        { get text() { throw new Error("getter should not be invoked") } }, { text: "", presentation: "html" }]) {
        assert.equal(isDisplayResult(value), false)
    }
    const decision = tableDecisions(component, {
        rows: [{ email: original }], transforms: new Map([["email", ready({ text: "=1+1", presentation: "plain" })]]),
    }).get("email")![0]
    assert.deepEqual(copyCellText({ email: original }, column, decision), { text: "'=1+1" })
})

test("bound derived labels do not disclose raw values when row context is absent", () => {
    assert.equal(derivedLabel({ ...chart, transforms: undefined }, undefined, "amount", "1234"), "1234")
    for (const scope of ["row", "page", "value"] as const) {
        const bound = { ...chart, transforms: [{ ...binding("amount"), scope }] }
        assert.notEqual(derivedLabel(bound, undefined, "amount", "1234"), "1234")
        const data = new Map([["amount", { state: "ready" as const, deadline: performance.now() + 30_000, values: ["shown"], derived: new Map([["1234", "converted"]]) }]])
        assert.equal(derivedLabel(bound, data, "amount", "1234"), scope === "value" ? "converted" : "衍生值不可用")
    }
})
