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
