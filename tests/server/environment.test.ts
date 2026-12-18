import assert from "node:assert/strict"
import { test } from "node:test"
import { applyLocalEnvironment } from "../../server/environment.js"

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
