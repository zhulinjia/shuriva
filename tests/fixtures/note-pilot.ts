import { randomUUID } from "node:crypto"
import { testAccess } from "./native-query.js"
import assert from "node:assert/strict"
import { mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, sep } from "node:path"
import type { TestContext } from "node:test"
import { hash } from "argon2"
import { createApplication } from "../../server/application.js"
import type { NoteGrant, NotePilot } from "../../server/actions/note-policy.js"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { createStorage } from "../../server/storage.js"
import { assertClarification, assistantInput, finishDraft, toolCall, turnOptions, type MockContext } from "./assistant-input.js"
import { startNotePostgres } from "./note-postgres.js"

export const reference = {
    id: "editNote", operation: "support.note.update", version: 1,
    trigger: { componentId: "people", event: "rowSubmit" },
} as const

export async function noteFixture(t: TestContext) {
    const bin = process.env.SHURIVA_PG_BIN
    assert.ok(bin)
    const resources = new AsyncDisposableStack()
    t.after(() => resources.disposeAsync())
    const pg = await startNotePostgres(bin)
    resources.defer(() => pg.close())
    const directory = mkdtempSync(join(tmpdir(), "shuriva-note-pilot-"))
    resources.defer(() => {
        const path = realpathSync(directory)
        assert.ok(path.startsWith(realpathSync(tmpdir()) + sep + "shuriva-note-pilot-"))
        rmSync(path, { recursive: true, force: true })
    })
    const storage = createStorage(directory)
    resources.defer(() => storage.close())
    storage.db.prepare("INSERT INTO admin(id, username, password_hash) VALUES (1, ?, ?)").run("admin", await hash("shuriva"))
    const grants: NoteGrant[] = []
    const pilot: NotePilot = { grants: () => grants, reviewer: "local-operator" }
    const seed = createApplication(storage, { pilot })
    try {
        const { id } = await seed.sources.create({ ...pg.source, name: "试点会员库" })
        const schema = await seed.sources.describe(id)
        await seed.sources.updateMetadata(id, { ...schema.preferences, access: testAccess(schema.tables) })
        const grant: NoteGrant = {
            sourceId: id, resourceId: pg.resourceId, table: "members", keyField: "id", noteField: "note",
            versionField: "version", enabled: true, canReadDiff: true,
            revision: 1, writer: pg.writer, verifier: pg.verifier,
        }
        grants.push(grant)
        const candidate = {
            version: 2, title: "客服备注验收",
            queries: [{ id: "members", datasourceId: id, sql: "SELECT id, nickname, note, version FROM members WHERE scope = :state ORDER BY id",
                parameters: { state: "enabled" } }],
            components: [{ type: "table", id: "people", title: "查看详情", queryId: "members" }],
            actions: [reference],
        }
        const assistant = new WorkspaceAssistant(seed.sources, () => ({
            async request(context) {
                const { results } = context as MockContext
                const input = JSON.stringify(context)
                assert.ok(!input.includes(pg.writer.password) && !input.includes(pg.verifier.password))
                assert.doesNotMatch(input, /小林|原备注|受限备注|bindingFingerprint|note_writer/)
                if (!results.length) return toolCall("list_workspace_capabilities", { category: "action", sourceId: id })
                assert.match(JSON.stringify(results[0]), /support\.note\.update/)
                if (results.length === 1) return toolCall("describe_dataset", { sourceId: id, tableName: "members" })
                const last = results.at(-1)!
                if (last.tool === "propose_workspace") return finishDraft(last.ref)
                return toolCall("propose_workspace", { mode: "create", candidate })
            },
        }), { catalog: seed.catalog })
        const initial = assistantInput({ instruction: "创建会员工作台，支持修改客服备注", datasourceIds: [id] })
        const question = assertClarification(await assistant.turn(initial, turnOptions))
        assert.match(question.text, /enabled/)
        const [draft] = await assistant.turn({
            ...initial, instruction: question.options[0]!.label, requestId: randomUUID(),
            continuation: { choices: question.options, choicesRef: question.choicesRef },
        }, turnOptions)
        assert.ok(draft?.kind === "draft" && draft.document.version === 2 && draft.document.actions?.length === 1)
        const saved = await seed.workspaces.create(draft.document)
        assert.equal(await pg.receiptCount(), 0)
        return { resources, directory, pg, storage, grant, grants, pilot, saved, document: draft.document }
    } finally {
        await seed.close()
    }
}
