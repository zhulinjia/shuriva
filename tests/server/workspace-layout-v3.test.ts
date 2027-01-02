import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { assistantTurnSchema } from "../../shared/schemas/assistant-turn.js"
import { workspaceDocumentSchema, queryOperation, type WorkspaceDocument } from "../../shared/schemas/workspace.js"
import { layoutContainerSchema, layoutOperationSchema, type LayoutContainer, type LayoutNode } from "../../shared/schemas/workspace-blocks/layout.js"
import { componentOrder, layoutRoot, applyLayout, findNode, layoutIssue } from "../../shared/workspace-layout.js"
import { duplicateComponent } from "../../shared/duplicate-component.js"
import { projectTarget, restoreTarget } from "../../server/ai/targeted-edit.js"
import { prepareCountEdit, applyCountEdit } from "../../server/ai/workspace-count-edit.js"
import { modelLayout, layoutContext, layoutPage } from "../../server/ai/layout-context.js"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { replayOperations } from "../../server/workspaces/editing/operations.js"
import { versionLayout } from "../../server/workspaces/version-preview.js"
import { assistantInput, fixturePrepareRead, fixtureSchema, scriptedDraft, toolCall, turnOptions } from "../fixtures/assistant-input.js"

const sourceId = randomUUID()
const source = {
    getPublic: () => ({ id: sourceId, name: "test", engine: "sqlite" as const }),
    isScopeCurrent: () => true, prepareRead: fixturePrepareRead,
    describe: async () => fixtureSchema({ warnings: [], tables: [{ name: "data", columns: [
        { name: "created", type: "DATETIME" }, { name: "amount", type: "INTEGER" },
    ] }] }),
}
const query = { id: "q", datasourceId: sourceId, table: "data", fields: ["created", "amount"], operation: queryOperation,
    sql: "SELECT created, amount FROM data" }
const leaf = (componentId: string, weight?: number) => ({ type: "component" as const, componentId, ...(weight && { weight }) })
const column = (id: string, ...children: LayoutNode[]): LayoutContainer => ({ id, type: "container", direction: "vertical", children })
const tree: LayoutContainer = { type: "container", id: "main", direction: "horizontal", gap: 13, filtersBeforeId: "right",
    children: [leaf("a", 73), { ...column("right", leaf("b"), leaf("c")), weight: 27 }] }
const doc = (layout?: LayoutContainer) => workspaceDocumentSchema.parse({
    version: 3, title: "布局测试", queries: [query], layout,
    components: ["a", "b", "c"].map(id => ({ type: id === "a" ? "table" : "count", id, queryId: "q", title: id })),
})
const task = (current: WorkspaceDocument) => ({ current, datasourceIds: [sourceId], instruction: "调整组件布局" })

test("layout grammar accepts arbitrary weights, depth and cardinality within parser safety, rejects legacy and malformed trees", () => {
    const current = doc(tree)
    const invalid = (changes: object) => assert.equal(workspaceDocumentSchema.safeParse({ ...current, ...changes }).success, false)
    invalid({ version: 2 })
    for (const bad of [{ layout: { width: "half" } }, { panel: { title: "旧分组" } }]) {
        invalid({ components: current.components.map(c => ({ ...c, ...bad })) })
    }
    for (const layout of [column("root", leaf("a")), column("root", leaf("a"), leaf("b"), leaf("a")),
        column("a", ...tree.children), column("root", ...tree.children, column("empty")),
        column("root", ...tree.children, leaf("missing")), { ...tree, filtersBeforeId: "b" }]) invalid({ layout })
    for (const weight of [0, -1, Infinity]) {
        assert.ok(!layoutOperationSchema.safeParse({ type: "layout.patch", nodeId: "a", changes: { weight } }).success)
    }
    let deep = column("root", ...Array.from({ length: 25 }, (_, i) => leaf("n" + i, (i + 1) / 29)))
    for (let n = 1; n < 64; n++) deep = column("p" + n, deep)
    assert.ok(layoutContainerSchema.safeParse(deep).success)
    assert.ok(!layoutContainerSchema.safeParse(column("extra", deep)).success)
    assert.ok(!layoutOperationSchema.safeParse({ type: "layout.update", componentId: "a", width: "half" }).success)
})

test("layout replay preserves unrelated bindings, insertion order and filter anchors or rejects the entire operation", () => {
    const current = doc(tree)
    const before = structuredClone(current)
    const result = replayOperations(current, [
        { type: "layout.move", nodeId: "a", parentId: "right", beforeId: "c" },
        { type: "layout.patch", nodeId: "a", changes: { weight: 0.75, height: 305 } },
        { type: "layout.replace", nodeId: "right", layout: column("right", leaf("c"), column("two", leaf("a", 0.75), leaf("b"))) },
    ])
    assert.ok("document" in result)
    assert.deepEqual(componentOrder(layoutRoot(result.document)), ["c", "a", "b"])
    assert.deepEqual(result.document.components, current.components)
    assert.deepEqual(result.document.queries, current.queries)
    assert.equal(result.document.layout?.filtersBeforeId, "right")
    assert.ok("issue" in replayOperations(current, [
        { type: "layout.patch", nodeId: "main", changes: { filtersBeforeId: "unknown" } },
        { type: "layout.move", nodeId: "a", parentId: "main", beforeId: "right" },
    ]))
    assert.throws(() => applyLayout(tree, { type: "layout.move", nodeId: "main", parentId: "right" }))
    assert.throws(() => applyLayout(tree, { type: "layout.replace", nodeId: "right", layout: column("x", leaf("b")) }))
    assert.deepEqual(current, before)
    const { targetId } = duplicateComponent(current, current.components[0]!)
    assert.deepEqual(componentOrder(layoutRoot(current)), ["a", targetId, "b", "c"])
    assert.equal(findNode(layoutRoot(current), targetId)?.weight, 73)
    assert.ok(workspaceDocumentSchema.safeParse(current).success)
})

test("geometry only admits current scoped rows, ignores fully hidden branches, rejects private extra fields and pages children", () => {
    const current = doc(column("main", column("private", leaf("a")), leaf("b"), leaf("c")))
    current.components[0]!.layout = { hidden: true }
    const input = assistantInput(task(current))
    const entry = { id: "main", width: 710, rows: [["b"], ["c"]] }
    input.canvas = { width: 720, height: 800, localRevision: 0, assistantExpanded: true, containers: [entry] }
    const valid = layoutContext(input, current, 4096, false)
    assert.ok("measuredRows" in valid)
    assert.deepEqual(valid.measuredRows, [entry])
    assert.ok(!layoutContext(input, current, 4096, true).canvas)
    assert.ok(!layoutContext({ ...input, canvas: { ...input.canvas, localRevision: 1 } }, current, 4096, false).canvas)
    const invalid = { ...input, canvas: { ...input.canvas, containers: [{ ...entry, rows: [["c", "b"]] }] } }
    assert.ok(!("measuredRows" in layoutContext(invalid, current, 4096, false)))
    assert.ok(!assistantTurnSchema.safeParse({ ...input, canvas: { ...input.canvas, text: "private" } }).success)
    assert.ok(assistantTurnSchema.safeParse(input).success)
    assert.match(JSON.stringify(layoutContext(input, current, 1, false)), /describe_workspace/)
    const page = layoutPage(current, "main", 1, 4096)
    assert.ok(page && "children" in page && page.children && page.children.length === 2)
    assert.equal(layoutPage(current, "private", 0, 4096)?.complete, true)
    assert.equal(layoutPage(current, "missing", 0, 4096), undefined)
})

test("selected count can resize only its leaf and cannot change the hidden parent or a sibling", () => {
    const current = doc(tree)
    const target = projectTarget(current, "b")
    assert.doesNotMatch(JSON.stringify(target.document.layout), /right|main/)
    const count = prepareCountEdit(target.document, "b")
    assert.ok("issues" in applyCountEdit(count, { layout: { direction: "horizontal" } }))
    const edit = applyCountEdit(count, { layout: { weight: 3.25, basis: 170 } })
    assert.ok("document" in edit)
    const restored = restoreTarget(target, { kind: "draft", mode: "edit", document: edit.document })
    assert.ok(restored.kind === "draft")
    assert.deepEqual(restored.document.layout, applyLayout(tree, { type: "layout.patch", nodeId: "b", changes: { weight: 3.25, basis: 170 } }))
    assert.deepEqual(restored.document.components, current.components)
    edit.document.layout!.direction = "horizontal"
    assert.equal(restoreTarget(target, { kind: "draft", mode: "edit", document: edit.document }).kind, "question")
})

function tabbed(tabs: string[]) {
    return doc(column("main", { type: "panel", id: "private-panel", mode: "group", title: "2025-02-01 统计",
        text: "private-note", children: ["a", "b", "c"].map((id, i) => ({ ...leaf(id), tab: tabs[i]! })) }))
}

test("redacted panel and distinct tab captions follow their original IDs during replacement or subtree reorder", async () => {
    const current = tabbed(["2025-02-01", "普通", "2025-02-28"])
    const first = current.components[0]!
    assert.ok(first.type === "table")
    first.period = { field: "created", range: { type: "fixed", from: "2025-02-01", to: "2025-02-28" } }
    const projection = modelLayout(current)
    assert.doesNotMatch(JSON.stringify(projection), /private-note|2025/)
    assert.equal(layoutIssue({ ...current, layout: projection }), undefined)
    const panel = projection.children[0]!
    assert.ok(panel.type === "panel")
    assert.equal(new Set(panel.children.map(c => c.tab)).size, 3)
    panel.children.reverse()
    const expected = structuredClone(current)
    const originalPanel = expected.layout!.children[0]!
    assert.ok(originalPanel.type === "panel")
    originalPanel.children.reverse()
    for (const mode of ["replace", "operations"] as const) {
        const result = await scriptedDraft(source, task(current), mode, visible => mode === "replace"
            ? { ...(visible as object), queries: [{ id: query.id }], layout: projection }
            : { operations: [{ type: "layout.replace", nodeId: panel.id, layout: panel }] })
        assert.deepEqual(result, expected)
    }
    const child = panel.children[0]!
    const { tab, ...nested } = child
    panel.children[0] = { ...column("wrapper", nested), tab }
    const regrouped = await scriptedDraft(source, task(current), "operations", () => ({
        operations: [{ type: "layout.replace", nodeId: panel.id, layout: panel }],
    }))
    assert.equal(findNode(layoutRoot(regrouped), "wrapper")?.tab, "2025-02-28")
    const moved = await scriptedDraft(source, task(current), "operations", () => ({
        operations: [{ type: "layout.move", nodeId: "b", parentId: panel.id, tab, beforeId: "c" }],
    }))
    assert.equal(findNode(layoutRoot(moved), "b")?.tab, "2025-02-28")
    const swapped = structuredClone(current)
    const p = swapped.layout!.children[0]!
    assert.ok(p.type === "panel")
    p.children = [p.children[0]!]
    swapped.layout!.children.push(leaf("b"), leaf("c"))
    const exchanged = await scriptedDraft(source, task(swapped), "operations", () => ({
        operations: [
            { type: "layout.move", nodeId: "b", parentId: p.id, tab: "指定时段" },
            { type: "layout.move", nodeId: "a", parentId: "main" },
        ],
    }))
    assert.deepEqual(findNode(layoutRoot(exchanged), p.id), { ...p, children: [{ ...leaf("b"), tab: "2025-02-01" }] })
    const long = "名".repeat(60)
    const history = versionLayout(tabbed([long + "甲", "普通", long + "乙"])).document
    assert.equal(layoutIssue(history), undefined)
})

test("unverified visual request produces a reviewable edit through the actual proposal tool", async () => {
    const current = doc(tree)
    let review = false
    const assistant = new WorkspaceAssistant(source, () => ({
        async request() {
            return toolCall("propose_workspace", { operations: [{ type: "layout.patch", nodeId: "a", changes: { weight: 58 } }] })
        },
    }))
    const [draft] = await assistant.turn(assistantInput(task(current)), { ...turnOptions, onFeedback: value => { review = !!value.reviewEdit } })
    assert.ok(draft?.kind === "draft")
    assert.equal(review, true)
})
