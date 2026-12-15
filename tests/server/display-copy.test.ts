import assert from "node:assert/strict"
import test from "node:test"
import type { WorkspaceTableColumn } from "../../shared/schemas/workspace.js"
import { cellContent, displayPage } from "../../src/components/workspace-blocks/table/cells/display-page.js"
import { copyCellText, copySelectedText } from "../../src/components/workspace-blocks/table/selection/copy-text.js"

function emailColumn(replacement = "-"): WorkspaceTableColumn {
    return {
        field: "email", label: "邮箱", format: "email",
        dictionary: [{ value: "a@auto.test", label: "原字典" }, { value: "b@mail.test", label: "正常邮箱" }],
        rules: [{ color: "gray", icon: "alert", when: [{ operator: "contains", value: "@auto.test" }] }],
        displayPlan: { version: 1, rules: [{
            id: "domain",
            when: {
                op: "text.eq", input: { op: "text.afterOnce", input: { op: "cell" }, separator: "@" },
                expected: "auto.test", case: "asciiInsensitive",
            },
            then: { op: "literal", value: replacement },
        }] },
    }
}

test("one page of decisions replaces the whole displayed and copied cell before dictionaries and clipboard escaping", () => {
    const column = emailColumn()
    const rows = [{ email: "a@auto.test" }, { email: "b@mail.test" }, { email: "c@AUTO.TEST" }, { email: "d@sub.auto.test" }]
    const original = structuredClone(rows)
    const decisions = displayPage([column], rows)
    const values = decisions.get("email")!
    assert.deepEqual(values.map(({ kind }) => kind), ["text", "inherit", "text", "inherit"])
    assert.deepEqual(cellContent(rows[0]!, column, undefined, values[0]), { kind: "text", value: "-", ruleId: "domain" })
    assert.deepEqual(copyCellText(rows[0]!, column, undefined, values[0]), { text: "'-" })
    assert.deepEqual(copyCellText(rows[1]!, column, undefined, values[1]), { text: "正常邮箱" })
    assert.deepEqual(copySelectedText({ fields: ["email"], columns: [column], rows, decisions }, [3, 1, 0, 2]),
        { text: "邮箱\n'-\n正常邮箱\n'-\nd@sub.auto.test" })
    assert.deepEqual(rows, original)
    assert.equal(displayPage([{ field: "email" }], rows).size, 0)
    const formula = emailColumn("=1+2")
    assert.deepEqual(copySelectedText({ fields: ["email"], columns: [formula], rows }, [0]), { text: "邮箱\n'=1+2" })
})

test("selection preserves unmatched lookup, matched null and a colliding match flag as different inputs", () => {
    const fields = ["__shuriva_lookup_matched", "email"]
    const lookup = { relationId: "lookup", fields: [{ field: "name", as: "email" }] }
    const column = emailColumn()
    column.displayPlan!.rules.push({ id: "empty", when: { op: "isEmpty", input: { op: "cell" } }, then: { op: "literal", value: "无" } })
    const rows = [
        { email: null, __shuriva_lookup_matched_: 0, __shuriva_lookup_matched: 1 },
        { email: null, __shuriva_lookup_matched_: 1, __shuriva_lookup_matched: 0 },
    ]
    const decisions = displayPage([column], rows, lookup, undefined, fields)
    assert.deepEqual(decisions.get("email")?.map((d) => d.kind), ["inherit", "text"])
    assert.deepEqual(copySelectedText({ fields, lookup, rows, decisions, columns: [column] }, [0, 1]), { text: "邮箱\n未匹配\n无" })
})

test("missing values, invalid plans and page budget failures cannot fall through to raw clipboard values", () => {
    const column = emailColumn()
    const rows = [{ email: "a@auto.test" }, { email: "x".repeat(2_100_000) }]
    const decisions = displayPage([column], rows)
    const first = decisions.get("email")![0]
    assert.deepEqual(first, { kind: "error", code: "budget_exceeded" })
    assert.ok("error" in copyCellText(rows[0]!, column, undefined, first))
    assert.ok("error" in copyCellText(rows[0]!, column, undefined))
    assert.ok("error" in copySelectedText({ fields: ["email"], columns: [column], rows, decisions }, [0]))
    assert.equal(displayPage([column], [{}]).get("email")?.[0]?.kind, "error")
    column.displayPlan!.rules = []
    assert.equal(displayPage([column], rows).get("email")?.[0]?.kind, "error")
})

test("historical marks override local plans without exposing rule text or falling back on broken markers", () => {
    const rows = Array.from({ length: 4 }, () => ({ email: "a@auto.test" }))
    const column = emailColumn("secret")
    const page = displayPage([column], rows, undefined, [{ field: "email", marks: ["dash", "custom", "unavailable", "inherit"] }])
    assert.deepEqual(page.get("email")?.map((d) => d.kind === "text" ? d.value : d.kind), ["-", "已替换", "error", "inherit"])
    for (const marks of [[], [{ field: "email", marks: ["inherit" as const] }]]) {
        assert.ok(displayPage([column], rows, undefined, marks).get("email")?.every((d) => d.kind === "error"))
    }
    const sanitized = displayPage([{ field: "email" }], rows, undefined, [{ field: "email", marks: ["dash", "custom", "unavailable", "inherit"] }])
    assert.deepEqual(page, sanitized)
})
