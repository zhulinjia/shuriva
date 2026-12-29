import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { join } from "node:path"
import { test } from "node:test"
import Database from "better-sqlite3"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { createApplication } from "../../server/application.js"
import { executeWorkspaceComponent } from "../../server/workspaces/runtime.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { assistantInput, fixtureAccess, toolCall, turnOptions } from "../fixtures/assistant-input.js"
import { nativeQuery } from "../fixtures/native-query.js"
import { createFixture } from "./fixture.js"

const steps = [["时间戳", "received"], ["接收时间", "received"], ["接收时刻", "received"], ["合计", "amount"], ["总额", "amount"], ["总金额", "amount"]] as const

test("C43–54 twelve consecutive saved edits retain the last binding and isolate two identical source schemas", async t => {
    const { directory, storage } = await createFixture(t)
    const app = createApplication(storage)
    const { sources, workspaces } = app
    t.after(() => app.close())
    const fields = ["received", "amount"]
    const raw = [
        { received: "2026-01-31T19:04:20.282Z", amount: 1990 },
        { received: "2026-02-28T18:03:10.182Z", amount: 305 },
    ]
    const queries = []
    for (const [index, row] of raw.entries()) {
        const path = join(directory, index + ".sqlite")
        const db = new Database(path)
        try {
            db.exec("CREATE TABLE events(received DATETIME, amount INTEGER)")
            db.prepare("INSERT INTO events VALUES (?, ?)").run(row.received, row.amount)
        } finally { db.close() }
        const { id } = await sources.create({ engine: "sqlite", name: "来源" + index, config: { path } })
        await sources.updateMetadata(id, { revision: 0, tables: [], relations: [], access: fixtureAccess({ events: fields }) })
        queries.push(nativeQuery(id, "SELECT received, amount FROM events", "events", fields, { id: "q" + index }))
    }
    const doc = workspaceDocumentSchema.parse({
        version: 2, title: "双来源", queries, components: queries.map(({ id }, i) => ({
            type: "table", id: "table" + i, queryId: id, title: "表" + i,
            columns: [{ field: "received", label: "时间" }, { field: "amount", label: "金额" }],
        })),
    })
    const original = await workspaces.create(doc)
    const conversationId = randomUUID()
    let dialogueRef: string | undefined
    let lastSavedEdit: object | undefined
    let round = 0
    let action: object
    const assistant = new WorkspaceAssistant(sources, () => ({
        async request(context) {
            const prompt = context as { purpose?: string; expected: { taskId: string; possibleRefs: string[] }[] }
            if (prompt.purpose === "review_delivery") {
                assert.equal(prompt.expected.length, 1)
                const { taskId, possibleRefs } = prompt.expected[0]!
                assert.equal(possibleRefs.length, 1)
                return toolCall("review_delivery", { decision: "deliver", items: [{ taskId, status: "completed", refs: possibleRefs }] })
            }
            if (lastSavedEdit) assert.partialDeepStrictEqual(context, { lastSavedEdit: [lastSavedEdit] })
            return toolCall("plan_workspace", action)
        },
    }), { assertSavedEditor(editor) {
        workspaces.assertRevision(editor.workspaceId, editor.revision)
        return workspaces.requireWorkspace(editor.workspaceId).document
    } })
    for (const [index, component] of doc.components.entries()) {
        const targetId = component.id
        for (const [step, [message, field]] of steps.entries()) {
            const instruction = (step ? "" : component.title) + "改标题为" + message
            const { document, revision, id: workspaceId } = workspaces.requireWorkspace(original.id)
            action = {
                delivery: { goal: "edit", requirements: [{ requirement: instruction }] },
                actions: [{ kind: "tableColumns", targetId, columns: [{ field, label: message }] }],
            }
            const blocks = await assistant.turn({
                ...assistantInput({ current: document, datasourceIds: queries.map(q => q.datasourceId), instruction }),
                conversationId, dialogueRef, editor: { kind: "saved", document, workspaceId, revision, localRevision: 0 },
            }, { ...turnOptions, onDialogue(value) { dialogueRef = value } })
            const draft = blocks.find(b => b.kind === "draft")
            assert.ok(draft?.mode === "edit" && dialogueRef)
            await workspaces.update(workspaceId, revision, draft.document)
            const saved = workspaces.requireWorkspace(workspaceId)
            assert.equal(saved.revision, original.revision + ++round)
            assert.deepEqual(saved.document.queries, original.document.queries)
            assert.deepEqual(saved.document.components[1 - index], document.components[1 - index])
            const table = saved.document.components[index]
            assert.ok(table?.type === "table")
            const column = table.columns?.find(c => c.field === field)
            assert.ok(column)
            const rows = await executeWorkspaceComponent(sources, saved.document, targetId)
            assert.deepEqual(rows, [raw[index]])
            assert.equal(column.label, message)
            lastSavedEdit = { id: targetId, change: "updated", fields: [field] }
        }
    }
    assert.equal(round, 12)
})
