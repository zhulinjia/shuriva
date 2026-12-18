import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { tableFingerprint } from "../../server/datasources/catalog-diff.js"
import { datasourceFieldType } from "../../server/datasources/field-capabilities.js"
import { currentRules, validateRules } from "../../server/datasources/semantics.js"
import { emptyDatasourcePreferences } from "../../shared/datasource-metadata.js"
import { rowScopeType } from "../../shared/row-scope.js"
import { datasourceSchemaResponse } from "../../shared/schemas/datasource-metadata.js"
import {
    businessRuleProposalSchema, businessRuleSchema, ruleHistorySchema, ruleProposalInputSchema, supportsDisplayScale,
} from "../../shared/schemas/source-semantics.js"
import {
    changeDisplayScale, editRule, emptyRule, fieldsAvailable, readRule,
} from "../../src/app/community/datasources/source-rule-form.js"
import { createFixture, WRITE_HEADERS } from "./fixture.js"

const sales = { name: "sales", columns: [{ name: "amount", type: "DECIMAL(14, 2)" }, { name: "stage", type: "TEXT" }] }
const table = { ...sales, fingerprint: tableFingerprint(sales) }
const amount = { ...emptyRule, field: "amount", label: "实付金额", unit: "分" }
const scaled = changeDisplayScale(amount, "cents")

test("only an explicit selection converts the original unit, edits reset confirmation and history keeps the choice", () => {
    assert.equal(readRule(table, amount, []).displayScale, undefined)
    const rule = { ...readRule(table, scaled, []), status: "confirmed" as const }
    assert.equal(rule.displayScale, "cents")
    assert.equal(rule.unit, "分")
    assert.equal(ruleHistorySchema.parse([{ revision: 1, semantics: [rule] }])[0]?.semantics[0]?.displayScale, "cents")
    const edited = editRule(rule)
    assert.equal(edited.displayScale, "cents")
    const wan = changeDisplayScale(edited, "wan")
    const next = readRule(table, wan, [rule])
    assert.equal(next.id, rule.id)
    assert.equal(next.status, "suggestion")
    assert.equal(next.unit, "元")
    assert.equal(next.displayScale, "wan")
    const cleared = readRule(table, changeDisplayScale(wan, undefined), [rule])
    assert.equal(cleared.displayScale, undefined)
    assert.equal(cleared.unit, "元")
    assert.throws(() => readRule(table, wan, [next]), /原规则已被修改/)
})

test("display scaling rejects incompatible units, dictionaries, time zones, counts and model proposals", () => {
    const rule = readRule(table, scaled, [])
    for (const fn of ["sum", "avg", "min", "max"]) {
        assert.ok(businessRuleSchema.safeParse({ ...rule, metric: { fn } }).success)
    }
    for (const invalid of [
        { field: undefined, unit: undefined }, { unit: "元" }, { displayScale: "percent" }, { dictionary: [] },
        { dictionary: [{ value: "1", label: "已付" }] }, { timeZone: "UTC" }, { metric: { fn: "count" } }, { metric: { fn: "countDistinct" } },
    ]) {
        assert.equal(businessRuleSchema.safeParse({ ...rule, ...invalid }).success, false)
    }
    assert.throws(() => readRule(table, { ...scaled, dictionary: "1=已付" }, []), /枚举字典/)
    assert.throws(() => readRule(table, { ...scaled, metric: { fn: "count", filters: [] } }, []), /非计数指标/)
    const proposal = { sourceId: randomUUID(), tableName: table.name, field: amount.field, label: amount.label, description: "结算金额" }
    assert.ok(ruleProposalInputSchema.safeParse(proposal).success)
    assert.equal(ruleProposalInputSchema.safeParse({ ...proposal, displayScale: "cents" }).success, false)
    assert.equal(businessRuleProposalSchema.safeParse({
        ...proposal, sourceName: "订单", sourceRevision: 1, fingerprint: table.fingerprint, displayScale: "cents",
    }).success, false)
})

test("the server and editor check the physical type even with a valid fingerprint", () => {
    const schema = { tables: [table], warnings: [], preferences: emptyDatasourcePreferences() }
    const rule = { ...readRule(table, scaled, []), status: "confirmed" as const }
    const wrong = { ...rule, field: "stage" }
    assert.throws(() => readRule(table, { ...scaled, field: wrong.field }, []), /数值字段/)
    assert.ok(!fieldsAvailable(table, wrong))
    assert.throws(() => validateRules(schema, [wrong]), /核对表和字段/)
    validateRules(schema, [rule])
    assert.deepEqual(currentRules({ ...schema, preferences: { semantics: [
        wrong, { ...rule, status: "suggestion" }, { ...rule, fingerprint: "0".repeat(64) }, rule,
    ] } }), [rule])
    for (const type of ["INTEGER", "INT8", "float4", "double precision", "DECIMAL(14, 2)", "TEXT", "DATE", "BOOLEAN", "unknown"]) {
        const kind = datasourceFieldType(type, "sqlite")
        assert.equal(supportsDisplayScale(type), kind === "number" || kind === "integer")
        assert.equal(supportsDisplayScale(type, "countDistinct"), false)
    }
    assert.equal(rowScopeType("DECIMAL(14, 2)"), undefined)
    assert.equal(rowScopeType("INTEGER"), "integer")
    assert.equal(rowScopeType("TEXT"), "text")
})

test("invalid conversion updates leave the confirmed rule and its revision intact", async t => {
    const { app, createSource, createSqliteFile, login } = await createFixture(t)
    const cookie = await login()
    const headers = { ...WRITE_HEADERS, cookie }
    const id = await createSource(cookie, "测试", createSqliteFile("paid", []))
    const url = "/api/datasources/" + id
    const read = async () => datasourceSchemaResponse.parse((await app.inject({ headers, url: url + "/schema" })).json())
    const { preferences, tables } = await read()
    const records = tables.find(t => t.name === "records")!
    const rule = { ...readRule(records, { ...scaled, field: "id" }, []), status: "confirmed" as const }
    const put = (revision: number, patch: object) => app.inject({
        method: "PUT", url: url + "/metadata", headers, payload: { ...preferences, revision, semantics: [{ ...rule, ...patch }] },
    })
    assert.equal((await put(preferences.revision, {})).statusCode, 200)
    const saved = (await read()).preferences
    assert.equal(saved.semantics?.[0]?.displayScale, "cents")
    assert.equal((await put(saved.revision, { field: "status" })).statusCode, 409)
    assert.equal((await put(saved.revision, { metric: { fn: "count" } })).statusCode, 400)
    assert.deepEqual((await read()).preferences, saved)
})
