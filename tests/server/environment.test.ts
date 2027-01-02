import assert from "node:assert/strict"
import { test } from "node:test"
import { applyLocalEnvironment } from "../../server/environment.js"
import { defaultAssistantLimits, defaultDescriptionLimits, readAssistantLimits } from "../../server/ai/assistant-limits.js"
import { ModelConfigError } from "../../server/config/model-limits.js"
import { readExtendedFields } from "../../server/datasources/schemas/inspection-policy.js"

test("the server reads only declared local options and keeps explicit host restrictions", () => {
    const environment: NodeJS.ProcessEnv = {}
    applyLocalEnvironment(environment, 'SHURIVA_API_ALLOWED_ORIGINS="http://127.0.0.1:8090"\nSHURIVA_HOST=ignored\nSHURIVA_DATA_DIR=ignored')
    assert.deepEqual(environment, {
        SHURIVA_API_ALLOWED_ORIGINS: "http://127.0.0.1:8090",
        SHURIVA_BROWSER_TRANSFORMS: "1", SHURIVA_BROWSER_TRANSFORMS_AI: "1",
    })
    const restricted = { SHURIVA_API_ALLOWED_ORIGINS: "", SHURIVA_BROWSER_TRANSFORMS: "0" }
    applyLocalEnvironment(restricted, "SHURIVA_API_ALLOWED_ORIGINS=http://127.0.0.1:8090\nSHURIVA_BROWSER_TRANSFORMS=1")
    assert.equal(restricted.SHURIVA_API_ALLOWED_ORIGINS, "")
    assert.equal(restricted.SHURIVA_BROWSER_TRANSFORMS, "0")
})

test("internal API origins remain disabled without an explicit list", () => {
    const env: NodeJS.ProcessEnv = {}
    applyLocalEnvironment(env, "")
    assert.equal(env.SHURIVA_API_ALLOWED_ORIGINS, "")
})

test("production and model controls are opt-in, with process settings taking precedence over .env", () => {
    const env: NodeJS.ProcessEnv = { SHURIVA_AI_ALLOWED_ORIGINS: "", SHURIVA_ORIGIN: "https://app.example.com" }
    applyLocalEnvironment(env, [
        "SHURIVA_PRODUCTION=1", "SHURIVA_SECURE_COOKIE=true", "SHURIVA_ORIGIN=https://local.example.com",
        "SHURIVA_AI_ALLOWED_ORIGINS=https://model.example.com", "SHURIVA_AI_DAILY_REQUESTS=20", "SHURIVA_AI_DAILY_TOKENS=0",
    ].join("\n"))
    assert.equal(env.SHURIVA_PRODUCTION, "1")
    assert.equal(env.SHURIVA_SECURE_COOKIE, "true")
    assert.equal(env.SHURIVA_ORIGIN, "https://app.example.com")
    assert.equal(env.SHURIVA_AI_ALLOWED_ORIGINS, "")
    assert.equal(env.SHURIVA_AI_DAILY_REQUESTS, "20")
    assert.equal(env.SHURIVA_AI_DAILY_TOKENS, "0")
})

test("the extended field allowlist is opt-in, accepts quoted local JSON and honors stricter host settings", () => {
    const target = { id: "00000000-0000-4000-8000-000000000001", table: "example", field: "category" }
    const example = `SHURIVA_AI_EXTENDED_FIELDS='[{"sourceId":"${target.id}","table":"example","field":"category"}]'`
    const env: NodeJS.ProcessEnv = {}
    assert.equal(readExtendedFields(env)(target), false)
    applyLocalEnvironment(env, example)
    assert.equal(readExtendedFields(env)(target), true)
    const host = { SHURIVA_AI_EXTENDED_FIELDS: "" }
    applyLocalEnvironment(host, example)
    assert.equal(readExtendedFields(host)(target), false)
})

test("assistant call counts are adaptive unless specified and all local options respect process overrides", () => {
    const defaults = readAssistantLimits({})
    assert.deepEqual(defaults, defaultAssistantLimits)
    assert.partialDeepStrictEqual(defaults, { timeoutSeconds: 180, requestKiB: 4096, promptKiB: 128 })
    assert.partialDeepStrictEqual(readAssistantLimits({}, defaultDescriptionLimits), { timeoutSeconds: 90, requestKiB: 1024 })
    assert.equal(defaults.toolCalls, null)
    assert.equal(defaults.repairs, null)
    assert.equal(readAssistantLimits({SHURIVA_AI_REPAIRS: ""}).repairs, null)
    assert.equal(defaults.modelRequests, null)
    const env: NodeJS.ProcessEnv = { SHURIVA_AI_TOOL_CALLS: "37", SHURIVA_AI_REPAIRS: "0" }
    applyLocalEnvironment(env, [
        "SHURIVA_AI_TOOL_CALLS=19", "SHURIVA_AI_MODEL_REQUESTS=21", "SHURIVA_AI_TIMEOUT_SECONDS=240",
        "SHURIVA_AI_EXPLANATION_SECONDS=6", "SHURIVA_AI_EXPLANATION_TOKENS=384",
        "SHURIVA_AI_REPAIRS=4", "SHURIVA_AI_STALL_LIMIT=3", "SHURIVA_AI_PROMPT_KIB=96", "SHURIVA_AI_REQUEST_KIB=2048",
        "SHURIVA_AI_TOOL_INPUT_BYTES=120000", "SHURIVA_AI_TOOL_OUTPUT_BYTES=42000",
        "SHURIVA_AI_TOTAL_TOOL_OUTPUT_BYTES=300000", "SHURIVA_AI_UNKNOWN=12",
    ].join("\n"))
    assert.equal(env.SHURIVA_AI_UNKNOWN, undefined)
    const limits = readAssistantLimits(env)
    assert.deepEqual(readAssistantLimits(env, defaultDescriptionLimits), limits)
    assert.deepEqual(limits, {
        inputTokens: null, outputTokens: null, toolCalls: 37, modelRequests: 21, timeoutSeconds: 240, repairs: 0, stallLimit: 3,
        explanationSeconds: 6, explanationTokens: 384,
        promptKiB: 96, requestKiB: 2048, toolInputBytes: 120000, toolOutputBytes: 42000, totalToolOutputBytes: 300000,
    })
    env.SHURIVA_AI_TOOL_CALLS = "1"
    assert.equal(limits.toolCalls, 37)
    assert.deepEqual(readAssistantLimits({ SHURIVA_AI_STALL_LIMIT: "9" }), { ...defaults, stallLimit: 9 })
})

test("invalid assistant settings name only the offending option and never echo its contents", () => {
    for (const [name, value] of [
        ["SHURIVA_AI_TOOL_CALLS", ""], ["SHURIVA_AI_TOOL_CALLS", "0"], ["SHURIVA_AI_MODEL_REQUESTS", "1.5"],
        ["SHURIVA_AI_TIMEOUT_SECONDS", "2147484"], ["SHURIVA_AI_REPAIRS", "-1"], ["SHURIVA_AI_STALL_LIMIT", "0"],
        ["SHURIVA_AI_EXPLANATION_SECONDS", "2147484"], ["SHURIVA_AI_EXPLANATION_TOKENS", "0"],
        ["SHURIVA_AI_PROMPT_KIB", String(Number.MAX_SAFE_INTEGER)], ["SHURIVA_AI_REQUEST_KIB", "1e3"],
        ["SHURIVA_AI_TOOL_INPUT_BYTES", "private-value"], ["SHURIVA_AI_TOOL_OUTPUT_BYTES", "0"],
        ["SHURIVA_AI_TOTAL_TOOL_OUTPUT_BYTES", "9007199254740992"],
    ] as const) {
        assert.throws(() => readAssistantLimits({ [name]: value }),
            error => error instanceof ModelConfigError && error.message.startsWith(name) && !error.message.includes("private-value"))
    }
})
