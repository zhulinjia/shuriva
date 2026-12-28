import type { TestContext } from "node:test"

export function enableTransformProposals(t: TestContext) {
    for (const key of ["SHURIVA_BROWSER_TRANSFORMS", "SHURIVA_BROWSER_TRANSFORMS_AI"]) {
        const previous = process.env[key]
        process.env[key] = "1"
        t.after(() => {
            if (previous === undefined) delete process.env[key]
            else process.env[key] = previous
        })
    }
}
