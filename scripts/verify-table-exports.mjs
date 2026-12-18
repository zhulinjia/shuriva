import assert from "node:assert/strict"
import { parse } from "csv-parse/sync"
import readWorkbook from "read-excel-file/universal-single-thread"

// These temporary databases have a literal search value containing wildcards and a fixed id > 0 filter.
export async function verifyTableExports(exports, saved, engine, label, ids, signal) {
    const actor = { session: "isolated-exports", signal, assertCurrent: () => signal.throwIfAborted() }
    const params = { controls: { label }, orderBy: { field: "id", direction: "desc" }, offset: 2 }
    const input = { revision: saved.revision, componentId: "table_" + engine, params }
    const fields = ["label", "id"]
    const options = () => exports.options(saved.id, input, actor)
    const { token } = await options()
    const bytes = await exports.download(saved.id, { ...input, format: "csv", scope: "all", token, fields }, actor)
    assert.deepEqual(parse(bytes, { bom: true }), [fields, ...ids.map(id => [label, String(id)])])
    const selected = [{ index: 0, values: [label, ids[2]] }]
    const next = await options()
    const file = await exports.download(saved.id, { ...input, format: "xlsx", scope: "selected", token: next.token, fields, selected }, actor)
    const [sheet] = await readWorkbook(file)
    assert.deepEqual(sheet.data, [fields, [label, ids[2]]])
    const stale = await options()
    await assert.rejects(exports.download(saved.id, { ...input, format: "csv", scope: "selected", token: stale.token,
        fields, selected: [{ index: 0, values: [label, ids[0]] }] }, actor))
    console.log(engine, "CSV all filtered rows, selected XLSX row on page two and stale selection refusal verified")
}
