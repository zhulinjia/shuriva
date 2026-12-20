import { assistantInput, scriptedDraft, turnOptions } from "../fixtures/assistant-input.js"
import { strict as assert } from "node:assert"
import { randomUUID } from "node:crypto"
import { test } from "node:test"
import { emptyDatasourcePreferences } from "../../shared/datasource-metadata.js"
import type { DatasourceSchema } from "../../shared/schemas/datasource-metadata.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { TurnResults } from "../../server/ai/turn-results.js"
import { confirmsZero, mentionsCountFilterValue } from "../../server/ai/count-filter-evidence.js"
import { providerInput } from "../fixtures/model-service.js"
import { publicProviders, updateProvider } from "../../server/ai/settings-policy.js"
import type { Configuration } from "../../server/ai/schemas/configuration.js"
import { describeDataset } from "../../server/ai/tools/describe-dataset.js"
import { ServiceError } from "../../server/errors.js"
import { storedWorkspaceDocumentSchema } from "../../shared/schemas/workspace-response.js"

const id = randomUUID()
const other = randomUUID()
const schema: DatasourceSchema = {
    tables: [{ name: "shops", kind: "table", columns: [{ name: "store", type: "TEXT" }] }],
    warnings: [],
    preferences: emptyDatasourcePreferences(),
}
const query = { id: "q", datasourceId: id, table: "shops", fields: ["store"], filters: [{ field: "store", value: "A", operator: "eq" }] }
const card = { type: "count", id: "first", title: "门店", queryId: "q" }
const doc = workspaceDocumentSchema.parse({ version: 2, title: "门店", queries: [query], components: [card] })
const source = { getPublic: (id: string) => ({ id, engine: "sqlite" as const, name: "样例" }),
    describe: async () => schema, isScopeCurrent: () => true }

test("new previews use the sole checked document without delivering invalid citations or changing saved edits", () => {
    const results = new TurnResults()
    const draft = { kind: "draft" as const, mode: "create" as const, document: doc }
    const edit = { ...draft, mode: "edit" as const }
    results.add({ observation: { ref: "r1", tool: "propose_workspace", data: { accepted: true } }, draft })
    const incorrect = { kind: "text" as const, refs: ["r1"], text: "unverified" }
    assert.deepEqual(results.deliver([incorrect], draft), [draft])
    const question = { kind: "question" as const, text: "请确认口径", options: [] }
    assert.deepEqual(results.deliver([question], draft), [draft])
    assert.deepEqual(results.deliver([question, question, { kind: "draft", ref: "r1" }], draft), [draft])
    const unverified = { ...question, options: [{ label: "不可用", ref: "r8:2" }] }
    assert.deepEqual(results.deliver([unverified]), [question])
    assert.deepEqual(results.deliver([unverified], draft), [draft])
    assert.deepEqual(results.deliver([{ kind: "draft", ref: "missing" }], draft), [draft])
    assert.throws(() => results.deliver([incorrect]))
    assert.throws(() => results.deliver([incorrect], edit))
    const valid = { ...incorrect, refs: [], text: "已生成预览" }
    assert.deepEqual(results.deliver([valid, { kind: "draft", ref: "r1" }], draft), [valid, draft])
    const evidence = { kind: "evidence" as const, ref: "r2", title: "结构", columns: [], rows: [] }
    results.add({ observation: { ref: "r2", tool: "describe_dataset", data: {} }, evidence })
    const fact = { ...valid, text: "核实了字段", refs: ["r2"] }
    assert.deepEqual(results.deliver([fact, question], draft), [evidence, fact, draft])
    assert.deepEqual(results.deliver([fact, incorrect, { kind: "draft", ref: "r8" }], draft), [evidence, fact, draft])
    const cited = { kind: "evidence" as const, ref: "r2" }
    assert.deepEqual(results.deliver([cited, cited], draft), [evidence, draft])
})

test("duration lengths do not confirm numeric or textual status codes", () => {
    for (const value of [7, "7", 30, "30"]) {
        const filter = { field: "status", operator: "eq" as const, value }
        assert.equal(mentionsCountFilterValue("最近7天、最近 30 天的成功订单", filter), false)
        assert.equal(mentionsCountFilterValue("past 7 days, last 30 days", filter), false)
        assert.equal(mentionsCountFilterValue("近7日，status 为 " + value, filter), true)
    }
})

test("Chinese numeric zero is literal evidence, including neither parts of decimals nor status codes", () => {
    const filter = { field: "amount", operator: "eq" as const, value: 0 }
    const columns = [{ name: "amount", description: "金额，以原始值统计" }, { name: "status" }]
    assert.equal(confirmsZero("金额为零的记录", filter, columns), true)
    for (const text of ["金额为零点一", "status 为零", "amount大于零", "金额不等于零", "显示全部，金额为零的也保留，不要筛选",
        "不统计金额为零的订单", "剔除金额为零的订单", "统计退款金额为零的订单", "统计金额为零的同时要求status为零"]) {
        assert.equal(confirmsZero(text, filter, columns), false)
    }
    assert.equal(confirmsZero("金额为零", filter, [...columns, { name: "other", description: "金额" }]), false)
    assert.equal(mentionsCountFilterValue("编号为零", { ...filter, value: "0" }), false)
    assert.equal(mentionsCountFilterValue("金额为零", filter, true), false)
})

test("retained filters survive caption edits, new placeholders and unused queries are rejected", async () => {
    const changed = { ...doc, queries: [{ ...doc.queries[0]!, filters: [] }] }
    const submit = (result: unknown, task: Parameters<typeof assistantInput>[0]) => scriptedDraft(source, task, task.current ? "replace" : "create", () => result, "shops")
    await assert.rejects(submit(changed, { current: doc, instruction: "只改标题", datasourceIds: [id] }), /工作台/)
    await assert.rejects(submit(changed, { current: doc, instruction: "把 store 的标题改为门店状态", datasourceIds: [id] }), /工作台/)
    await assert.rejects(submit(changed, { current: doc, instruction: "不要清除所有固定条件", datasourceIds: [id] }), /工作台/)
    assert.deepEqual(await submit(changed, { current: doc, instruction: "移除 store 的固定条件", datasourceIds: [id] }), changed)
    const named = { ...doc, queries: [{ ...doc.queries[0]!, fields: ["名称"], filters: [{ operator: "eq" as const, field: "名称", value: "A" }] }] }
    const context = { ...source, describe: async () => ({ ...schema, tables: [{ ...schema.tables[0]!, columns: [{ name: "名称", type: "TEXT" }] }] }) }
    const cleared = { ...named, queries: [{ ...named.queries[0]!, filters: [] }] }
    const namedSubmit = (task: Parameters<typeof assistantInput>[0]) => scriptedDraft(context, task, "replace", () => cleared)
    assert.deepEqual(await namedSubmit({ current: named, instruction: "移除名称的筛选条件，标题保持不变", datasourceIds: [id] }), cleared)
    await assert.rejects(namedSubmit({ current: named, instruction: "把名称的标题改为客户名称", datasourceIds: [id] }), /工作台/)
    const template = { ...query, filters: [{ field: "store", operator: "contains", value: "{{store}}" }] }
    await assert.rejects(submit({ ...doc, queries: [template] }, { instruction: "新增门店搜索", datasourceIds: [id] }), /工作台/)
    const unused = { ...doc, queries: [...doc.queries, { ...query, id: "other" }] }
    assert.equal(workspaceDocumentSchema.safeParse(unused).success, false)
    assert.equal(storedWorkspaceDocumentSchema.safeParse(unused).success, false)
})

test("assistant creation and replacement reject an unsupported document version before accepting the draft", async () => {
    const current = { ...doc, queries: [{ ...doc.queries[0]!, filters: [] }] }
    const candidate = { ...current, title: "新标题" }
    for (const mode of ["create", "replace"] as const) {
        const task = { instruction: "使用新标题", datasourceIds: [id], current: mode === "replace" ? current : undefined }
        const submit = (version: number) => scriptedDraft(source, task, mode, () => ({ ...candidate, version }), "shops")
        assert.deepEqual(await submit(2), candidate)
        await assert.rejects(submit(1), { reason: "ai_invalid_workspace" })
    }
})

test("targeted count edits require only the target source and preserve the rest of the document", async () => {
    const current = workspaceDocumentSchema.parse({
        ...doc, queries: [...doc.queries, { ...query, id: "q2", datasourceId: other }],
        components: [card, { ...card, id: "second", queryId: "q2" }],
    })
    const reads: string[] = []
    const edited = await scriptedDraft({
        ...source, describe: async (sourceId) => {
            reads.push(sourceId)
            if (sourceId === other) throw new Error("offline")
            return schema
        },
    }, { current, instruction: "重命名", datasourceIds: [id, other], targetComponentId: "first" }, "count", () => ({ title: "新标题" }))
    assert.deepEqual(new Set(reads), new Set([id]))
    assert.deepEqual(edited.queries, current.queries)
    assert.deepEqual(edited.components[1], current.components[1])
    assert.equal(edited.components[0]?.title, "新标题")
})

test("generation preserves source conflicts and enforces a byte budget before model invocation", async () => {
    let calls = 0
    const model = () => ({ request: async () => { calls++; return { kind: "finish", blocks: [{ kind: "text", text: "ok" }] } } })
    const conflict = new ServiceError("conflict", "版本已更新", "file_revision_conflict")
    const changed = new WorkspaceAssistant({ ...source, describe: async () => { throw conflict } }, model)
    await assert.rejects(changed.turn(assistantInput({ instruction: "显示", datasourceIds: [id] }), turnOptions), (e) => e === conflict)
    const columns = Array.from({ length: 400 }, (_, index) => ({ name: String(index), type: "TEXT", comment: "字".repeat(300) }))
    const large = new WorkspaceAssistant({ ...source, describe: async () => ({ ...schema, tables: [{ ...schema.tables[0]!, columns }] }) }, model)
    await large.turn(assistantInput({ instruction: "显示", datasourceIds: [id] }), turnOptions)
    assert.equal(calls, 1, "wide tables are not sent in the initial request")
    await assert.rejects(large.turn(assistantInput({ instruction: "字".repeat(50000), datasourceIds: [id] }), turnOptions), { reason: "ai_context_too_large" })
    assert.equal(calls, 1)
})

test("provider updates use the revision that was actually edited and preserve long API model IDs", () => {
    const state: Configuration = { version: 4, activeServiceId: null, profiles: {} }
    const model = "x".repeat(120)
    const initial = providerInput({ baseUrl: "https://example.test", model, apiKey: "test" })
    updateProvider(state, initial)
    const profile = publicProviders(state).providers.find((p) => p.provider === "custom")
    assert.ok(profile?.configured)
    assert.equal(profile.defaultModel, model)
    assert.equal(profile.models[0]?.label.length, 80)
    const input = { ...initial, revision: profile.revision }
    updateProvider(state, input)
    assert.throws(() => updateProvider(state, input), (e) => e instanceof ServiceError && e.reason === "ai_provider_revision_conflict")
})

test("evidence distinguishes complete Chinese values and field-specific NULL assertions", () => {
    const check = (text: string, field: string, value: string | null, operator: "eq" | "ne" = "eq") =>
        mentionsCountFilterValue(text, { field, value, operator })
    const instruction = "只统计名称为阳光店的门店"
    assert.equal(check(instruction, "名称", "阳光"), false)
    assert.equal(check(instruction, "名称", "阳光店"), true)
    const note = "名称为空值，且状态非空"
    assert.equal(mentionsCountFilterValue(note, { field: "名称", operator: "eq", value: null }, true), true)
    assert.equal(mentionsCountFilterValue(note, { field: "名称", operator: "ne", value: null }, true), false)
    assert.equal(mentionsCountFilterValue("备注为空值", { field: "状态", operator: "eq", value: null }, true), false)
    const orderInstruction = "这张卡只统计待付款订单，仍然跟随门店筛选"
    assert.equal(check(orderInstruction, "status", "待付款"), true)
    assert.equal(check(orderInstruction, "status", "待付"), false)
    assert.equal(check("只统计待付款订单号", "status", "待付款"), false)
    assert.equal(check("备注为空，且状态为已付款", "状态", null), false)
    assert.equal(check("备注为空，且状态为已付款", "备注", null), true)
    for (const text of ["paidAt 非空", "只统计 paidAt 非空 的记录", "paidAt != null", "paidAt=非空", "paidAt IS NOT NULL"]) {
        assert.equal(check(text, "paidAt", null, "ne"), true)
        assert.equal(check(text, "paidAt", null), false)
    }
    assert.equal(check("paidAt = null", "paidAt", null), true)
    assert.equal(check("paidAt = 'null'", "paidAt", null), false)
    assert.equal(check("paidAt != null", "createdAt", null, "ne"), false)
    assert.equal(check("会员充值金额", "paidAt", null, "ne"), false)
    assert.equal(check("不考虑 paidAt 非空", "paidAt", null, "ne"), false)
    assert.equal(check("paid.(time) 非空", "paid.(time)", null, "ne"), true)
    assert.equal(check("paidXtime 非空", "paid.(time)", null, "ne"), false)
    assert.equal(check("名称为空值，且状态非空", "名称", null), true)
    assert.equal(check("名称为空值，且状态非空", "名称", null, "ne"), false)
    assert.equal(check("名称为空值，且状态非空", "状态", null, "ne"), true)
})

test("describe_dataset can read subsequent relations independently of field pages", () => {
    const relations = Array.from({ length: 9 }, (_, i) => ({
        fromTable: "shops", toTable: "shops", source: "user" as const, id: String(i), mappings: [{ from: "a", to: "b" }],
    }))
    const page = describeDataset.execute({ sourceId: id, tableName: "shops", relationCursor: 8 }, {
        getDataset: () => ({ ...schema.tables[0]!, engine: "file", columns: [], relations, warnings: [] }),
    })
    assert.ok(page.ok)
    assert.deepEqual(page.data.relations.map((relation) => relation.id), ["8"])
    assert.equal(page.data.nextRelationCursor, null)
})

test("targeted lookup edits see only the authorized target columns projected by this query", async () => {
    const relationId = randomUUID()
    const queryWithLookup = {
        ...query, fields: ["store", "state"], filters: [],
        lookup: { relationId, fields: [{ as: "state", field: "status" }] },
    }
    const current = workspaceDocumentSchema.parse({ ...doc, queries: [queryWithLookup] })
    const metadata: DatasourceSchema = {
        ...schema,
        tables: [...schema.tables, { name: "catalog", kind: "table", columns: [
            { name: "id", type: "TEXT" }, { name: "status", type: "TEXT" }, { name: "private_note", type: "TEXT" },
        ] }],
        preferences: {
            ...emptyDatasourcePreferences(),
            relations: [{ id: relationId, fromTable: "shops", toTable: "catalog", mappings: [{ from: "store", to: "id" }], description: "" }],
            tables: [{ name: "catalog", description: "", columns: [{ name: "status", description: "待付款的值为 P。" }] }],
        },
    }
    const draft = await scriptedDraft({
        ...source, getPublic: () => ({ id, engine: "file", name: "file" }), describe: async () => metadata,
    }, { current, datasourceIds: [id], targetComponentId: "first", instruction: "只统计待付款" }, "count", (context) => {
        const serialized = JSON.stringify(context)
        assert.ok(serialized.includes("待付款的值为 P"))
        assert.ok(!serialized.includes("private_note"))
        return { filters: [{ field: "state", operator: "eq", value: "P" }] }
    })
    assert.equal(draft.components[0]?.type, "count")
})
