import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { test } from "node:test"
import { chromium } from "playwright-core"
import { createApp } from "../server/app.js"
import { createApplication } from "../server/application.js"
import type { WorkflowPilot } from "../server/actions/workflow-policy.js"
import { getQueryRelations } from "../server/datasources/query-relations.js"
import { resolveRowsRelation } from "../server/datasources/related-rows.js"
import { workspaceDocumentSchema } from "../shared/schemas/workspace.js"
import { noteFixture } from "./fixtures/note-pilot.js"
import { startRefundSandbox } from "./fixtures/refund-sandbox.js"
import { pageAction, requestAction } from "./fixtures/workflow-pilot.js"

test("Chrome on PostgreSQL: a confirmed parent note clears the child, independent download and sandbox controls remain usable", async (t) => {
    const { storage, grant, pg, document, pilot, resources } = await noteFixture(t)
    const sandbox = await startRefundSandbox()
    resources.defer(() => sandbox.close())
    await pg.admin.query(`CREATE TABLE public.visits (id integer PRIMARY KEY, member_id integer NOT NULL, label text);
        INSERT INTO public.visits VALUES (1,1,'首次到访'),(2,2,'再次到访');
        GRANT SELECT ON public.visits TO reader`)
    const { sourceId, resourceId } = grant
    const base = { table: "members", revision: 1, enabled: true, sourceId }
    const workflows: WorkflowPilot = {
        reviewer: "local-operator",
        exports: () => [{ ...base, columns: ["id", "nickname"] }],
        refunds: { ...sandbox.endpoint, grants: () => [{ ...base, resourceId, keyField: "id" }] },
    }
    const seed = createApplication(storage, { pilot }, workflows)
    try {
        // A physical FK would install triggers on members and violate the note pilot's write policy.
        const { tables, preferences } = await seed.sources.describe(sourceId)
        const metadata = await seed.sources.updateMetadata(sourceId, { ...preferences, relations: [{
            id: randomUUID(), description: "", fromTable: "visits", toTable: "members", mappings: [{ from: "member_id", to: "id" }],
        }] })
        const relations = getQueryRelations(tables, metadata.relations, "postgresql", sourceId)
        const relationId = relations.find((relation) => relation.fromTable === "visits")?.id
        assert.ok(relationId)
        const mapping = resolveRowsRelation(sourceId, "postgresql", tables, relations, relationId)
        assert.ok(mapping)
        const { keyField, childField, keyType, mappingFingerprint } = mapping
        const rowsFrom = { componentId: "people", relationId, keyField, childField, keyType, mappingFingerprint }
        const actions = [
            seed.catalog.bind({ ...pageAction, trigger: { ...pageAction.trigger, componentId: "people" } }, document.queries[0]!, tables),
            seed.catalog.bind({ ...requestAction, trigger: { ...requestAction.trigger, componentId: "people" } }, document.queries[0]!, tables),
        ]
        const combined = workspaceDocumentSchema.parse({
            ...document, title: "跨操作验收", actions: [...document.actions!, ...actions],
            queries: [...document.queries, {
                id: "visits",
                datasourceId: sourceId,
                table: "visits",
                fields: ["id", "label"],
                operation: { id: "data.query", version: 2 } as const,
                sql: "SELECT id, label FROM visits",
                identity: "id",
            }],
            components: [...document.components, { id: "child", type: "table", title: "到访历史", queryId: "visits", rowsFrom }],
        })
        await seed.workspaces.create(combined)
    } finally { await seed.close() }
    const app = await createApp(storage, { serveStatic: true, notes: { pilot }, workflows })
    resources.defer(() => app.close())
    const origin = await app.listen({ host: "127.0.0.1", port: 0 })
    const browser = await chromium.launch({ channel: "chrome" })
    resources.defer(() => browser.close())
    const page = await browser.newPage()
    page.setDefaultTimeout(15_000)
    const button = (name: string) => page.getByRole("button", { name, exact: true }).first()
    await page.goto(origin + "/community")
    await page.getByLabel("管理员账号").fill("admin")
    await page.getByLabel("密码", { exact: true }).fill("shuriva")
    await button("登录").click()
    await page.getByRole("main").getByRole("button", { name: "跨操作验收", exact: true }).click()
    const child = page.getByRole("region", { name: "到访历史" })
    await button("查看关联记录：1").click()
    await child.getByRole("cell", { name: "首次到访" }).waitFor()
    await button("修改客服备注：1").click()
    await page.getByRole("textbox", { name: "新备注" }).fill("已核验")
    const prepared = page.waitForResponse((res) => res.url().endsWith("/prepare"))
    await button("核对修改").click()
    const preview = await prepared
    assert.ok(preview.ok(), await preview.text())
    await button("确认修改 1 条").click()
    await page.getByRole("cell", { name: "已核验" }).waitFor()
    await child.getByText(/请先在/).waitFor()
    assert.equal(await child.getByRole("cell").count(), 0)
    await button("查看关联记录：2").click()
    await child.getByRole("cell", { name: "再次到访" }).waitFor()
    await button("导出当前页").click()
    const download = page.waitForEvent("download")
    await button("确认下载 CSV").click()
    assert.equal(await (await download).failure(), null)
    await button("申请退款（沙箱）：1").click()
    await button("确认提交申请").click()
    await page.getByText(/沙箱已受理退款申请，未发生真实退款/).waitFor()
    assert.deepEqual(sandbox.calls, { posts: 1, gets: 0, accepted: 1 })
    assert.equal(await pg.receiptCount(), 1)
    assert.equal((await pg.row()).version, 8)
    assert.equal((await pg.row(2)).version, 7)
})
