import { fixtureServiceId } from "./fixtures/model-service.js"
import assert from "node:assert/strict"
import { once } from "node:events"
import { readFile } from "node:fs/promises"
import { createServer } from "node:http"
import { test } from "node:test"
import { parse } from "csv-parse/sync"
import { chromium } from "playwright-core"
import { createApp } from "../server/app.js"
import { AiSettingsStore } from "../server/ai/config-store.js"
import { updateProvider } from "../server/ai/settings-policy.js"
import { finishDraft, toolCall, type MockContext } from "./fixtures/assistant-input.js"
import { chatToolReply } from "./fixtures/chat-tool-reply.js"
import { startRefundSandbox } from "./fixtures/refund-sandbox.js"
import { pageAction, requestAction, workflowFixture, type WorkflowFixture } from "./fixtures/workflow-pilot.js"

const table = "settlements_q7"
const key = "entry_no"
const name = "recipient_alias"

function step({ results }: MockContext, sourceId: string) {
    const previous = results.at(-1)
    if (previous?.tool === "propose_workspace") return finishDraft(previous.ref)
    if (!previous) return toolCall("list_workspace_capabilities", { delivery: { goal: "create", requirements: [{ requirement: "创建结算清单" }] }, category: "action", sourceId })
    if (results.length === 1) return toolCall("describe_dataset", { sourceId, tableName: table })
    return toolCall("propose_workspace", {
        mode: "create", presentation: "live",
        candidate: {
            version: 2, title: "组合验收",
            queries: [{ id: "items", datasourceId: sourceId, sql: `SELECT ${key}, ${name}, memo FROM ${table} ORDER BY ${key}`, limit: 2 }],
            components: [{ type: "table", id: "list", queryId: "items", title: "结算清单" }],
            actions: [pageAction, requestAction],
        },
    })
}

async function installModels({ storage, resources, sourceId, workflows }: WorkflowFixture) {
    const models: string[] = []
    let leaked = false
    const server = createServer(async (req, res) => {
        let body = ""
        for await (const chunk of req) body += chunk
        const { model, messages } = JSON.parse(body)
        const context = JSON.parse(messages[1].content)
        models.push(model)
        const serialized = JSON.stringify(context)
        if (/演示甲|演示乙|演示丙|未授权内容|bindingFingerprint|executionId/.test(serialized) ||
            serialized.includes(workflows.refunds!.secret)) leaked = true
        const binding = context.actionBindings?.find((item: { operation: string }) => item.operation === "refund.request")
        const action = context.purpose === "edit_plan"
            ? toolCall("plan_workspace", { delivery: { goal: "edit", requirements: [{ requirement: "移除退款操作" }] },
                actions: [{ kind: "removeAction", actionId: binding?.actionId, targetId: binding?.targetId }] })
            : step(context, sourceId)
        const reply = chatToolReply(action, "assistant_step")
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(reply))
    })
    server.listen(0, "127.0.0.1")
    await once(server, "listening")
    const stop = async () => {
        if (!server.listening) return
        const closed = once(server, "close")
        server.close()
        server.closeAllConnections()
        await closed
    }
    resources.defer(stop)
    const address = server.address()
    assert.ok(address && typeof address === "object")
    new AiSettingsStore(storage).change((config) => updateProvider(config, {
        provider: "custom", serviceId: fixtureServiceId, serviceName: "Fixture", revision: 0, apiKey: "fixture-only",
        baseUrl: "http://127.0.0.1:" + address.port + "/v1", defaultModel: "model-a",
        models: ["model-a", "model-b"].map((id) => ({ id, label: id, enabled: true })),
    }))
    return { models, stop, assertPrivate: () => assert.equal(leaked, false) }
}

test("Chrome reviews and saves action changes, switches models and preserves independent actions after shutdown", async (t) => {
    const sandbox = await startRefundSandbox()
    t.after(() => sandbox.close())
    const fixture = await workflowFixture(t, sandbox.endpoint)
    const { workflows, storage, resources, db, grants, refunds } = fixture
    db.exec(`CREATE TABLE settlements_q7(entry_no INTEGER PRIMARY KEY, recipient_alias TEXT, memo TEXT);
        INSERT INTO settlements_q7 VALUES (11,'演示甲','未授权内容'),(22,'演示乙','未授权内容'),(33,'演示丙','未授权内容');`)
    grants[0] = { ...grants[0]!, revision: 2, table, columns: [key, name] }
    refunds[0] = { ...refunds[0]!, revision: 2, table, keyField: key }
    const model = await installModels(fixture)
    const app = await createApp(storage, { workflows, serveStatic: true })
    resources.defer(() => app.close())
    const origin = await app.listen({ host: "127.0.0.1", port: 0 })
    const browser = await chromium.launch({ channel: "chrome" })
    resources.defer(() => browser.close())
    const page = await browser.newPage()
    page.setDefaultTimeout(15_000)
    const actions: string[] = []
    page.on("request", (request) => {
        if (/\/actions\/|\/action-downloads|\/refund-executions/.test(request.url())) actions.push(new URL(request.url()).pathname)
    })
    const button = (label: string) => page.getByRole("button", { name: label, exact: true }).first()
    const cell = (value: string) => page.getByRole("cell", { name: value, exact: true })
    const refund = page.getByRole("button", { name: /^申请退款（沙箱）(?:：.+)?$/ }).first()
    const download = button("导出当前页")
    await page.goto(origin + "/community?workspace=new")
    await page.getByLabel("管理员账号").fill("admin")
    await page.getByLabel("密码", { exact: true }).fill("shuriva")
    await button("登录").click()
    await button("选择数据源").click()
    await page.getByLabel("选择 结算验收库").check()
    await button("确认选择").click()
    const field = page.getByRole("textbox", { name: "描述你想完成的业务任务" })
    await field.fill("查询结算清单，可以导出当前页和在沙箱申请退款")
    const turn = () => page.waitForResponse(origin + "/api/assistant/turns")
    const first = turn()
    await field.press("Enter")
    const response = await first
    assert.ok(response.ok(), await response.text())
    await cell("演示甲").waitFor()
    assert.ok(await download.isDisabled() && await refund.isDisabled())
    assert.deepEqual([...new Set(model.models)], ["model-a"])
    const savedResult = page.waitForResponse((r) => r.url() === origin + "/api/workspaces" && r.request().method() === "POST")
    await button("保存工作台").click()
    const saved = await (await savedResult).json()
    assert.deepEqual(saved.document.actions.map((a: { operation: string }) => a.operation), ["file.export", "refund.request"])
    assert.equal(saved.document.actions[1].keyField, key)
    const url = origin + "/api/workspaces/" + saved.id
    await button("保存工作台").waitFor({ state: "hidden" })
    await button("收起 AI").waitFor()
    const review = page.getByRole("dialog", { name: "确认工作台变更" })
    const count = model.models.length
    await page.getByLabel("生成模型", { exact: true }).selectOption(JSON.stringify({ provider: "custom", serviceId: fixtureServiceId, modelId: "model-b" }))
    async function remove() {
        await page.getByLabel("描述工作台需求", { exact: true }).fill("仅移除沙箱退款操作，保留当前页导出")
        const edit = turn()
        await button("发送").click()
        const result = await edit
        assert.ok(result.ok(), await result.text())
        assert.equal((await result.json()).blocks[0]?.kind, "draft")
        await review.getByText(/移除业务操作.*申请退款.*表格「结算清单」.*entry_no.*settlements_q7/).waitFor()
    }
    await remove()
    await review.getByRole("button", { name: "保留当前草稿" }).click()
    await refund.waitFor()
    await page.getByRole("button", { name: /^申请退款（沙箱）：/ }).first().waitFor()
    assert.ok(await refund.isEnabled() && await download.isEnabled())
    assert.deepEqual(await (await page.request.get(url)).json(), saved)
    await remove()
    const committing = page.waitForResponse((r) => r.url() === url && r.request().method() === "PUT")
    await review.getByRole("button", { name: "确认并保存" }).click()
    const updated = await (await committing).json()
    assert.equal(updated.id, saved.id)
    assert.equal(updated.revision, saved.revision + 1)
    assert.deepEqual(updated.document.actions, [saved.document.actions[0]])
    await refund.waitFor({ state: "hidden" })
    assert.deepEqual(await (await page.request.get(url)).json(), updated)
    assert.deepEqual([...new Set(model.models.slice(count))], ["model-b"])
    assert.deepEqual(actions, [])
    model.assertPrivate()
    await model.stop()
    const invocations = model.models.length
    // Restore both bindings in the isolated test workspace before checking revoked grants without a model.
    const restored = await page.request.put(url, {
        headers: { origin, "x-shuriva-request": "1" },
        data: { revision: updated.revision, document: saved.document },
    })
    assert.ok(restored.ok())
    assert.deepEqual((await restored.json()).document, saved.document)
    refunds[0]!.enabled = false
    await page.reload()
    await cell("演示甲").waitFor()
    await page.getByText(/当前未开放退款申请/).first().waitFor()
    assert.ok(await refund.isDisabled() && await download.isEnabled())
    await button("下一页").click()
    await cell("演示丙").waitFor()
    await download.click()
    const event = page.waitForEvent("download")
    await button("确认下载 CSV").click()
    const csv = await readFile(await (await event).path(), "utf8")
    assert.deepEqual(parse(csv, { bom: true }), [[key, name], ["33", "演示丙"]])
    assert.doesNotMatch(csv, /memo|未授权内容|演示甲|演示乙/)
    assert.deepEqual(actions, ["/api/workspaces/" + saved.id + "/actions/csv/export/prepare",
        "/api/workspaces/" + saved.id + "/actions/csv/export/execute", "/api/action-downloads"])
    assert.deepEqual(sandbox.calls, { posts: 0, gets: 0, accepted: 0 })
    assert.equal(model.models.length, invocations)
})
