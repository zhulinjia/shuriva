import assert from "node:assert/strict"
import { test } from "node:test"
import { formatViewerJson } from "../../src/components/workspace-blocks/shared/viewer-json.js"

test("JSON viewing preserves quoted syntax, repeated keys and numeric tokens without rounding", () => {
    const input = '{"id":9007199254740993,"id":1.300e-7,"note":"a\\"b, [ ] \\u003c","items":[{},[],true,null]}'
    const formatted = formatViewerJson(input)
    assert.ok(formatted)
    assert.equal(formatted.text, [
        "{", '  "id": 9007199254740993,', '  "id": 1.300e-7,', '  "note": "a\\"b, [ ] \\u003c",',
        '  "items": [', "    {},", "    [],", "    true,", "    null", "  ]", "}",
    ].join("\n"))
    assert.deepEqual(formatted.spans.map(({ start, end }) => formatted.text.slice(start, end)), [
        '"id"', "9007199254740993", '"id"', "1.300e-7", '"note"', '"a\\"b, [ ] \\u003c"', '"items"', "true", "null",
    ])
})

test("JSON viewing rejects invalid text and keeps deep indentation bounded", () => {
    for (const text of ["", "plain text", '{"a":}', "[42,]"]) assert.equal(formatViewerJson(text), undefined)
    const input = "[".repeat(10000) + "0" + "]".repeat(10000)
    const formatted = formatViewerJson(input)
    assert.ok(formatted && formatted.text.length < 40 * input.length)
    assert.equal(formatted.text.replace(/\s/g, ""), input)
})
