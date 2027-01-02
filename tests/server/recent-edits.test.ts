import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { recordEdit, visibleEdits } from "../../shared/recent-edits.js"
import { assistantTurnSchema } from "../../shared/schemas/assistant-turn.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { assistantInput } from "../fixtures/assistant-input.js"

const id = randomUUID()
const source = randomUUID()
const document = workspaceDocumentSchema.parse({
    version: 3, title: "统计",
    queries: [{
        id: "q",
        datasourceId: source,
        table: "private-table",
        fields: ["day", "total"],
        filters: [],
        operation: { id: "data.query", version: 2 } as const,
        sql: "SELECT day, total FROM \"private-table\" WHERE day = :p0",
        parameters: {"p0":"private-value"},
    }],
    components: [{ id: "trend", title: "private-title", type: "chart", chartType: "line", queryId: "q", xField: "day", yField: "total" }],
})

test("focus follows three acknowledged edits, resolves only visible identifiers, and cannot carry data or authority", () => {
    const second = structuredClone(document)
    second.components.push({ ...second.components[0]!, id: "sibling" })
    const first = recordEdit(document, { id, revision: 2, document: second })
    assert.deepEqual(first.turns, [[{ id: "sibling", change: "added" }]])
    const third = structuredClone(second)
    third.components[0]!.title = "new private-title"
    const updated = recordEdit(second, { id, revision: 3, document: third }, first)
    const filtered = structuredClone(second)
    filtered.queries[0]!.parameters!.p0 = "private-filter"
    const changed = recordEdit(second, { id, revision: 3, document: filtered }, first)
    assert.deepEqual(changed.turns[0]?.map((item) => item.id), ["trend", "sibling"])
    assert.doesNotMatch(JSON.stringify(changed), /private-/)
    assert.deepEqual(updated.turns[0], [{ id: "trend", change: "updated" }])
    assert.equal(visibleEdits({ workspaceId: id, revision: 3, recent: updated }, third)?.length, 2)
    const moved = recordEdit(third, { id, revision: 4, document: { ...third, components: third.components.toReversed() } }, updated)
    assert.equal(moved.turns[0]?.[0]?.change, "moved")
    const last = { ...second.components[0]!, id: "last" }
    const appended = { ...second, components: [...second.components, last] }
    const firstAtTop = { ...second, components: [last, ...second.components] }
    const focused = recordEdit(appended, { id, revision: 5, document: firstAtTop })
    assert.deepEqual(focused.turns[0], [{ id: "last", change: "moved" }])
    const drawer = { id: "drawer", type: "detail" as const, queryId: "q", title: "详情", rowFrom: { componentId: "table", keyField: "day" } }
    const table = { id: "table", type: "table" as const, queryId: "q", title: "表格" }
    const start = { ...second, components: [table, drawer, second.components[0]!, last] }
    const end = { ...second, components: [last, drawer, table, second.components[0]!] }
    assert.deepEqual(recordEdit(start, { id, revision: 6, document: end }).turns[0], [{ id: "last", change: "moved" }])
    const removed = recordEdit(third, { id, revision: 5, document }, moved)
    assert.equal(removed.turns.length, 3)
    assert.doesNotMatch(JSON.stringify(removed), /sibling|private-|fields/)
    assert.equal(recordEdit(document, { id, revision: 7, document }, removed).turns.length, 1)
    assert.equal(visibleEdits({ workspaceId: id, revision: 2, recent: first }, document), undefined)
    assert.equal(visibleEdits({ workspaceId: id, revision: 3, recent: first }, second), undefined)
    assert.equal(visibleEdits({ workspaceId: randomUUID(), revision: 2, recent: first }, second), undefined)
})

test("untrusted history has a strict boundary and cannot inject titles, evidence or filter values", () => {
    const base = assistantInput({ instruction: "调整", current: document, datasourceIds: [source] })
    const recent = recordEdit(document, { id, revision: 2, document })
    const parse = (turns: unknown) => assistantTurnSchema.safeParse({ ...base, editor: {
        ...base.editor, kind: "saved", workspaceId: id, revision: 2, recent: { ...recent, turns },
    } }).success
    assert.ok(parse([[{ id: "trend", change: "updated" }]]))
    assert.ok(!parse([[], [], [], []]))
    for (const key of ["title", "query", "value", "objectRef"]) assert.ok(!parse([[{ id: "trend", change: "added", [key]: "private" }]]))
})
