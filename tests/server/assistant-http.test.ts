import assert from "node:assert/strict"
import { test } from "node:test"
import { randomUUID } from "node:crypto"
import { DatasourceService } from "../../server/datasources/service.js"
import { ServiceError } from "../../server/errors.js"
import { seedModelService } from "../fixtures/model-service.js"
import { assistantErrorSchema, assistantResponseSchema, evidenceResponseSchema } from "../../shared/schemas/assistant-turn.js"
import { assistantInput, toolCall } from "../fixtures/assistant-input.js"
import { chatToolReply } from "../fixtures/chat-tool-reply.js"
import { createApplication } from "../../server/application.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { createFixture, documentFor, WRITE_HEADERS } from "./fixture.js"

test("saved targeted edits keep sibling sources, private settings and shared queries outside the model request", async t => {
    const { app, storage, login, createSqliteFile, createSource } = await createFixture(t)
    const cookie = await login()
    const headers = { ...WRITE_HEADERS, cookie }
    const id = await createSource(cookie, "本次来源", createSqliteFile("example", ["private-record"]))
    const other = await createSource(cookie, "private-source", createSqliteFile("other", ["private-other"]))
    const original = documentFor(id)
    const current = workspaceDocumentSchema.parse({
        ...original, title: "private-page", description: "private-description",
        queries: [{ ...original.queries[0], filters: [{ field: "status", operator: "eq", value: "private-filter" }] },
            { ...original.queries[0], datasourceId: other, id: "private-second" }],
        components: [
            { ...original.components[0], layout: { hidden: true } },
            { ...original.components[0], id: "private-sibling", title: "private-title", queryId: "private-second" },
            { type: "detail", id: "private-detail", queryId: "records", title: "private-row", rowFrom: { componentId: "table", keyField: "id" } },
        ],
    })
    const created = await app.inject({ method: "POST", url: "/api/workspaces", headers, payload: current })
    assert.equal(created.statusCode, 201, created.body)
    const { id: workspaceId, revision } = created.json()
    const input = assistantInput({ instruction: "把选中的表标题改成订单", datasourceIds: [id, other], current, targetComponentId: "table" })
    seedModelService(storage, { provider: "custom", baseUrl: "https://example.test", apiKey: "fixture", model: input.aiModel.modelId })
    const messages: string[] = []
    t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
        messages.push(String(init.body))
        return Response.json(chatToolReply(toolCall("plan_workspace", { actions: [
            { kind: "rename", targetId: "table", title: "订单" },
        ] }), "assistant_step"))
    })
    const editor = { ...input.editor, kind: "saved", workspaceId, revision }
    const ask = (datasourceIds: string[]) => app.inject({
        method: "POST", url: "/api/assistant/turns", headers, payload: { ...input, editor, datasourceIds },
    })
    assert.equal((await ask([])).statusCode, 400)
    assert.equal(messages.length, 0)
    const response = await ask([id, other])
    assert.equal(response.statusCode, 200, response.body)
    const [block] = assistantResponseSchema.parse(response.json()).blocks
    assert.ok(block?.kind === "draft", response.body)
    assert.deepEqual(block.document, { ...current, components: current.components.map(c => c.id === "table" ? { ...c, title: "订单" } : c) })
    assert.equal(messages.length, 1)
    assert.doesNotMatch(messages[0]!, /private-/)
    assert.ok(!messages[0]!.includes(other))
    assert.equal((await ask([other])).statusCode, 409)
    assert.equal(messages.length, 1)
})

test("HTTP evidence pages do not rerun the model, while a natural-language continuation invokes the selected service", async (t) => {
    const { app, storage, login, createSqliteFile, createSource } = await createFixture(t)
    const cookie = await login()
    const id = await createSource(cookie, "示例库", createSqliteFile("sample", ["private-business-value"]))
    const input = assistantInput({ instruction: "有哪些表？", datasourceIds: [id] })
    seedModelService(storage, { provider: "custom", baseUrl: "https://example.test", apiKey: "fixture", model: input.aiModel.modelId })
    const post = (operation: string, payload: object) => app.inject({
        method: "POST", url: "/api/assistant/" + operation, headers: { ...WRITE_HEADERS, cookie }, payload,
    })
    let sends = 0
    t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
        const body = String(init.body)
        assert.ok(!body.includes("private-business-value"))
        const context = JSON.parse(JSON.parse(body).messages.at(-1).content)
        sends++
        const step = context.results.length
            ? { kind: "finish", blocks: [{ kind: "evidence", ref: "r1" }] }
            : context.page ? toolCall(context.page.tool, context.page.args) : toolCall("list_datasets", {})
        return Response.json(chatToolReply(step, "assistant_step"))
    })
    const missingSource = await post("turns", { ...input, datasourceIds: [] })
    assert.equal(missingSource.statusCode, 400)
    assert.equal(sends, 0)
    const reply = await post("turns", input)
    assert.equal(reply.statusCode, 200, reply.body)
    const [catalog] = assistantResponseSchema.parse(reply.json()).blocks
    assert.ok(catalog?.kind === "evidence")
    const pageRef = catalog.rows[0]?.pageRef
    assert.ok(pageRef)
    const outage = t.mock.method(DatasourceService.prototype, "describe", async () => {
        throw new ServiceError("unavailable", "temporary failure")
    })
    const retry = await post("turns", { ...input, continuation: { objectRef: catalog.rows[0]!.objectRef } })
    assert.equal(retry.statusCode, 503, retry.body)
    assert.equal(assistantErrorSchema.parse(retry.json()).action, "retry")
    const offline = await post("evidence-page", { requestId: randomUUID(), pageRef })
    assert.equal(offline.statusCode, 503, offline.body)
    assert.equal(assistantErrorSchema.parse(offline.json()).action, "retry")
    assert.equal(sends, 2)
    outage.mock.restore()
    const timeout = t.mock.method(DatasourceService.prototype, "describe", async () => {
        throw new ServiceError("upstream_failure", "模型服务响应超时", "ai_timeout")
    })
    const slow = await post("evidence-page", { requestId: randomUUID(), pageRef })
    const failureOnPage = assistantErrorSchema.parse(slow.json())
    assert.equal(failureOnPage.action, "retry")
    assert.equal(failureOnPage.stage, "sources")
    assert.match(failureOnPage.error, /数据源结构超时/)
    assert.equal(sends, 2)
    timeout.mock.restore()
    const page = await post("evidence-page", { requestId: randomUUID(), pageRef })
    const { block } = evidenceResponseSchema.parse(page.json())
    assert.ok(block.rows.some(({ cells }) => cells[0] === "status"))
    assert.equal(sends, 2)
    const next = await post("turns", { ...input, requestId: randomUUID(), instruction: "继续查字段", continuation: { pageRef } })
    assert.equal(next.statusCode, 200, next.body)
    assert.equal(sends, 4)
    const denied = await post("evidence-page", { requestId: randomUUID(), pageRef: pageRef + "x" })
    assert.equal(denied.statusCode, 409)
    assert.equal(assistantErrorSchema.parse(denied.json()).action, "refresh")
    const stale = await post("turns", { ...input, aiModel: { ...input.aiModel, serviceRevision: 0 } })
    assert.equal(stale.statusCode, 409)
    const failure = assistantErrorSchema.parse(stale.json())
    assert.equal(failure.requestId, input.requestId)
    assert.equal(failure.action, "reselect")
    assert.equal(sends, 4)
})

for (const change of ["logout", "profile", "revision"] as const) {
    test(`HTTP ${change} between model steps blocks the next send`, async (t) => {
        const { app, storage, login, createSqliteFile, createSource } = await createFixture(t)
        const cookie = await login()
        const headers = { ...WRITE_HEADERS, cookie }
        const id = await createSource(cookie, "临时来源", createSqliteFile("example", ["pending"]))
        const { workspaces } = createApplication(storage)
        const saved = await workspaces.create(workspaceDocumentSchema.parse(documentFor(id)))
        const input = assistantInput({ instruction: "帮我看看可以怎么改", datasourceIds: [id], current: saved.document })
        const config = { provider: "custom" as const, baseUrl: "https://example.test", apiKey: "fixture", model: input.aiModel.modelId }
        seedModelService(storage, config)
        let sends = 0
        t.mock.method(globalThis, "fetch", async () => {
            sends++
            if (change === "logout") {
                const logout = await app.inject({ method: "POST", url: "/api/auth/logout", headers })
                assert.ok(logout.statusCode < 300)
            } else if (change === "profile") {
                seedModelService(storage, { ...config, apiKey: "replaced-fixture", revision: 1 })
            } else {
                await workspaces.update(saved.id, saved.revision, { ...saved.document, title: "已修改" })
            }
            return Response.json(chatToolReply(toolCall("describe_workspace", {}), "assistant_step"))
        })
        const payload = { ...input, editor: { ...input.editor, kind: "saved", workspaceId: saved.id, revision: saved.revision } }
        const reply = await app.inject({ method: "POST", url: "/api/assistant/turns", headers, payload })
        assert.equal(reply.statusCode, change === "logout" ? 401 : 409, reply.body)
        assert.equal(assistantErrorSchema.parse(reply.json()).action, { logout: "login", profile: "reselect", revision: "refresh" }[change])
        assert.equal(sends, 1)
    })
}
