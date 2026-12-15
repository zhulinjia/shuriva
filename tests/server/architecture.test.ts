import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

test("architecture check rejects runtime cycles and fixture dependencies, but allows lazy and type-only edges", (t) => {
    const root = mkdtempSync(join(tmpdir(), "shuriva-architecture-"))
    t.after(() => rmSync(root, { recursive: true, force: true }))
    for (const directory of ["src/app/community", "server", "shared"]) mkdirSync(join(root, directory), { recursive: true })
    const script = fileURLToPath(new URL("../../scripts/check-architecture.mjs", import.meta.url))
    const check = () => spawnSync(process.execPath, [script], { cwd: root, encoding: "utf8" })
    writeFileSync(join(root, "src/a.ts"), 'export { value } from "@/b"')
    const b = join(root, "src/b.ts")
    writeFileSync(b, 'import type { value } from "./a.js"; export const load = () => import("./a")')
    // Include an anonymous callback above the threshold and one exactly on it.
    const callback = (span: number) => `[1].map(() => {\n${"\n".repeat(span - 1)}})\n`
    writeFileSync(join(root, "src/review.ts"), callback(121) + callback(120))
    const valid = check()
    assert.equal(valid.status, 0, valid.stderr)
    assert.match(valid.stdout, /src\/review.ts:1 +函数跨度 121 行/)
    assert.doesNotMatch(valid.stdout, /函数跨度 120 行/)
    writeFileSync(b, 'import "./a.js"')
    writeFileSync(join(root, "src/app/community/client.ts"), 'export const load = () => import("../../../tests/browser-fixture")')
    const invalid = check()
    assert.equal(invalid.status, 1)
    assert.match(invalid.stderr, /src\/a → src\/b → src\/a|src\/b → src\/a → src\/b/)
    assert.match(invalid.stderr, /community\/client.ts:1/)
})
