import assert from "node:assert/strict"
import test from "node:test"
import { displayCapabilities } from "../../server/ai/tools/display-capabilities.js"
import { EDIT_PLAN_PROMPT, TRANSFORM_PLAN_PROMPT, TRANSFORM_SOURCE_PROMPT } from "../../server/ai/prompt.js"

test("display guidance describes opt-in script lookups without prescribing business conversions", () => {
    const text = JSON.stringify([displayCapabilities(), EDIT_PLAN_PROMPT, TRANSFORM_PLAN_PROMPT, TRANSFORM_SOURCE_PROMPT])
    assert.match(text, /plan_transform/)
    assert.match(text, /lookup=true/)
    assert.doesNotMatch(text, /formatField|displayRule|clearDictionaryColors|format=dictionary|datetimeMinute|Asia\/Shanghai|北京时间|showCurrency|showTimeZone/)
})
