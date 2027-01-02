import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { layoutDiagnosis, layoutIssue } from "../../shared/workspace-layout.js"
import { queryOperation, workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import type { LayoutContainer, LayoutNode, LayoutPanel } from "../../shared/schemas/workspace-blocks/layout.js"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { replayOperations } from "../../server/workspaces/editing/operations.js"
import type { WorkspaceOperation } from "../../server/workspaces/editing/schemas/operations.js"
import { draftFeedback, draftSchemaIssues, type Feedback } from "../../server/ai/validation-feedback.js"
import { assertDraft, assistantInput, fixturePrepareRead, fixtureSchema, toolCall, turnOptions } from "../fixtures/assistant-input.js"

const sourceId = randomUUID()
const source = {
    getPublic: () => ({ id: sourceId, name: "测试", engine: "sqlite" as const }),
    isScopeCurrent: () => true, prepareRead: fixturePrepareRead,
    describe: async () => fixtureSchema({ warnings: [], tables: [{ name: "sample", columns: [{ name: "id", type: "INTEGER" }] }] }),
}
const query = { id: "q", datasourceId: sourceId, sql: "SELECT id FROM sample" }
const components = ["private_a", "private_b", "private_c"].map(id => ({ type: "table" as const, id, title: id, queryId: "q" }))
const leaf = (componentId: string, tab?: string): LayoutNode => ({ type: "component", componentId, ...(tab && { tab }) })
const box = (id: string, ...children: LayoutNode[]): LayoutContainer => ({ type: "container", id, direction: "vertical", children })
const panel = (...children: LayoutNode[]): LayoutPanel => ({ type: "panel", id: "private_panel", title: "private_title", mode: "group", children })
const layout = box("private_root", leaf("private_a"), box("private_group", leaf("private_b"), leaf("private_c")))
const duplicate = box("private_root", leaf("private_a"), box("private_group", leaf("private_a"), leaf("private_c")))
const current = workspaceDocumentSchema.parse({ version: 3, title: "测试", components, layout,
    queries: [{ ...query, fields: ["id"], operation: queryOperation, table: "sample" }] })

function diagnose(layout: LayoutContainer) {
    const document = { ...current, layout }
    const issue = layoutDiagnosis(document)
    assert.ok(issue)
    assert.equal(layoutIssue(document), issue.message)
    const parsed = workspaceDocumentSchema.safeParse(document)
    assert.ok(!parsed.success)
    const feedback = draftFeedback(draftSchemaIssues(parsed.error))
    assert.partialDeepStrictEqual(feedback, [{ path: issue.path, constraint: { layout: issue.layout } }])
    assert.doesNotMatch(JSON.stringify(feedback), /private_/)
    return issue
}

test("layout references distinguish repeats, missing, unknown and owned leaves using document positions", () => {
    assert.equal(layoutDiagnosis(current), undefined)
    assert.equal(layoutDiagnosis({ components }), undefined)
    const repeated = diagnose(duplicate)
    assert.deepEqual(repeated.path, ["layout", "children", 1, "children", 0, "componentId"])
    assert.deepEqual(repeated.layout, { kind: "duplicate", componentIndex: 0,
        relatedPath: ["layout", "children", 0, "componentId"], missingComponentIndices: [1] })
    const unknown = diagnose(box("root", leaf("private_unknown"), ...layout.children))
    assert.deepEqual(unknown.layout, { kind: "unknown" })
    const missing = diagnose(box("root", leaf("private_c")))
    assert.deepEqual(missing.path, ["layout", "children"])
    assert.deepEqual(missing.layout, { kind: "missing", missingComponentIndices: [0, 1] })
    for (const extra of [{ rowFrom: { componentId: "private_a" } }, { rowsFrom: { componentId: "private_a" } },
        { subview: { ownerId: "private_a" } }]) {
        const owned = layoutDiagnosis({ layout, components: components.map((item, index) => index === 1 ? { ...item, ...extra } : item) })
        assert.deepEqual(owned?.layout, { kind: "non_independent", componentIndex: 1, relatedPath: ["components", 1, "id"] })
    }
})

test("container collisions, empty groups, anchors and tabs point at the failing node without copying values", () => {
    const root = (...children: LayoutNode[]) => box("private_root", ...children)
    const id = diagnose(box("private_a", ...layout.children))
    assert.deepEqual(id.layout, { kind: "id_conflict", componentIndex: 0, relatedPath: ["components", 0, "id"] })
    const repeated = diagnose(root(...layout.children, box("private_group")))
    assert.deepEqual(repeated.path, ["layout", "children", 2, "id"])
    assert.deepEqual(repeated.layout, { kind: "id_conflict", relatedPath: ["layout", "children", 1, "id"] })
    const empty = diagnose(root(...layout.children, panel()))
    assert.equal(empty.layout.kind, "empty")
    assert.deepEqual(empty.path, ["layout", "children", 2, "children"])
    assert.equal(diagnose({ ...layout, tab: "private_tab" }).layout.kind, "root_tab")
    const anchor = diagnose({ ...layout, filtersBeforeId: "private_b" })
    assert.equal(anchor.layout.kind, "filter_anchor")
    assert.deepEqual(anchor.path, ["layout", "filtersBeforeId"])
    const mixed = diagnose(root(panel(leaf("private_a"), leaf("private_b", "private_tab"))))
    assert.equal(mixed.layout.kind, "tab_group")
    assert.deepEqual(mixed.path, ["layout", "children", 0, "children", 1, "tab"])
    const tab = diagnose(root(panel(leaf("private_a", "private_x"), leaf("private_b", "private_y"), leaf("private_c", "private_x"))))
    assert.deepEqual(tab.path, ["layout", "children", 0, "children", 2, "tab"])
    assert.deepEqual(tab.layout, { kind: "tab_order", relatedPath: ["layout", "children", 0, "children", 0, "tab"] })
})

async function simulate(steps: object[], edit = false) {
    const prompts: { validation?: Feedback[] }[] = []
    const assistant = new WorkspaceAssistant(source, () => ({
        async request(context) {
            prompts.push(context as typeof prompts[number])
            assert.ok(steps.length, "Unexpected extra decision")
            return steps.shift()
        },
    }))
    const blocks = await assistant.turn(assistantInput({ instruction: "排列三个表格", datasourceIds: [sourceId],
        ...(edit && { current }) }), turnOptions)
    return { draft: assertDraft(blocks), prompts }
}

test("the next creation decision sees the exact duplicate and displaced component and can resubmit", async () => {
    const create = (layout: LayoutContainer) => toolCall("propose_workspace", { create: { title: "测试", queries: [query], components, layout } })
    const { draft, prompts } = await simulate([toolCall("describe_dataset", { sourceId, tableName: "sample" }), create(duplicate), create(layout)])
    assert.deepEqual(draft.layout, layout)
    const issue = prompts[2]?.validation?.[0]
    assert.deepEqual(issue?.path, ["candidate", "layout", "children", 1, "children", 0, "componentId"])
    assert.deepEqual(issue?.constraint?.layout, { kind: "duplicate", componentIndex: 0,
        relatedPath: ["layout", "children", 0, "componentId"], missingComponentIndices: [1] })
    assert.doesNotMatch(JSON.stringify(issue), /private_/)
})

function rejected(...operations: WorkspaceOperation[]) {
    const before = structuredClone(current)
    const result = replayOperations(current, operations)
    assert.ok("issue" in result)
    assert.deepEqual(current, before)
    assert.doesNotMatch(JSON.stringify(result.issue), /private_/)
    return result.issue
}

test("edit diagnostics name the submitted attribute and never infer an owner across mixed edits", () => {
    const patch = { type: "layout.patch", nodeId: "private_root", changes: { filtersBeforeId: "private_absent" } } as const
    const move = { type: "layout.move", nodeId: "private_a", parentId: "private_group" } as const
    assert.deepEqual(rejected(patch).path, ["operations", 0, "changes", "filtersBeforeId"])
    assert.deepEqual(rejected({ ...patch, nodeId: "private_a", changes: { direction: "horizontal" } }).path,
        ["operations", 0, "changes", "direction"])
    assert.deepEqual(rejected({ ...move, nodeId: "private_absent" }).path, ["operations", 0, "nodeId"])
    assert.deepEqual(rejected({ ...move, parentId: "private_a" }).path, ["operations", 0, "parentId"])
    assert.deepEqual(rejected({ ...move, beforeId: "private_absent" }).path, ["operations", 0, "beforeId"])
    assert.deepEqual(rejected({ ...move, tab: "private_tab" }).path, ["operations", 0, "tab"])
    const mixed = rejected(patch, move)
    assert.deepEqual(mixed.path, ["operations"])
    assert.ok(!("layout" in mixed))
})

test("a replacement reports only locations inside its own submitted subtree", () => {
    const replace = (layout: LayoutNode) => ({ type: "layout.replace" as const, nodeId: "private_group", layout })
    const same = rejected(replace(box("new", leaf("private_b"), leaf("private_b"))))
    assert.partialDeepStrictEqual(same, { path: ["operations", 0, "layout", "children", 1, "componentId"],
        layout: { kind: "duplicate", relatedPath: ["layout", "children", 0, "componentId"] } })
    assert.doesNotMatch(JSON.stringify(same), /componentIndex|missingComponentIndices/)
    const conflict = rejected(replace(box("private_root", leaf("private_b"), leaf("private_c"))))
    assert.deepEqual(conflict.path, ["operations", 0, "layout", "id"])
    assert.doesNotMatch(JSON.stringify(conflict), /relatedPath/)
    const local = rejected(replace(box("new", leaf("private_b"), box("new", leaf("private_c")))))
    assert.partialDeepStrictEqual(local, { path: ["operations", 0, "layout", "children", 1, "id"],
        layout: { kind: "id_conflict", relatedPath: ["layout", "id"] } })
    const wrong = rejected(replace(box("new", leaf("private_a"), leaf("private_c"))))
    assert.deepEqual(wrong.path, ["operations", 0, "layout", "children", 0, "componentId"])
    const incomplete = rejected(replace(leaf("private_c")))
    assert.deepEqual(incomplete.path, ["operations", 0, "layout"])
})

test("an edit receives a submitted operation path after title extraction and can deliver a corrected revision", async () => {
    const replace = (layout: LayoutContainer) => toolCall("propose_workspace", { operations: [
        { type: "workspace.rename", title: "修订" }, { type: "layout.replace", nodeId: "private_group", layout },
    ] })
    const corrected = box("new", leaf("private_c"), leaf("private_b"))
    const { prompts, draft } = await simulate([replace(box("new", leaf("private_c"), leaf("private_c"))), replace(corrected)], true)
    assert.deepEqual(draft.layout?.children[1], corrected)
    const issue = prompts[1]?.validation?.[0]
    assert.deepEqual(issue?.path, ["candidate", "operations", 1, "layout", "children", 1, "componentId"])
    assert.deepEqual(issue?.constraint?.layout, { kind: "duplicate", relatedPath: ["layout", "children", 0, "componentId"] })
    assert.doesNotMatch(JSON.stringify(issue), /private_/)
})
