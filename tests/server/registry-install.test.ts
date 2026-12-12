import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { createServer } from "node:http"
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import test from "node:test"

test("registry relocation preserves ambiguous flat files and independent canonical modules", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "shuriva-registry-"))
    t.after(() => rm(root, { recursive: true, force: true }))
    const components = join(root, "components")
    await mkdir(join(components, "a"), { recursive: true })
    await mkdir(join(components, "b"))
    await writeFile(join(root, "components.json"), JSON.stringify({ aliases: { components: "@/components" } }))
    await writeFile(join(root, "tsconfig.json"), JSON.stringify({ compilerOptions: { paths: { "@/*": ["./*"] } } }))
    const filenames = ["components/a/card.tsx", "components/b/card.tsx", "components/view.tsx"]
    const registry = createServer((_, res) => res.end(JSON.stringify({
        name: "views", files: filenames.map((path) => ({ path, type: "registry:component" })),
    })))
    await new Promise<void>((resolve) => registry.listen(0, "127.0.0.1", resolve))
    t.after(() => { registry.close() })
    const address = registry.address()
    assert.ok(address && typeof address !== "string")
    const url = `http://127.0.0.1:${address.port}/views.json`
    const run = (flag: string) => promisify(execFile)(process.execPath, ["scripts/install-registry.mjs", url, "--root", root, flag])
    const view = join(components, "view.tsx")
    const ambiguous = 'import "@/components/card"'
    await writeFile(view, ambiguous)
    const flat = join(components, "card.tsx")
    await writeFile(flat, "flat")
    await run("--dry-run")
    await assert.rejects(run("--skip-cli"), /歧义/)
    assert.equal(await readFile(flat, "utf8"), "flat")
    assert.equal(await readFile(view, "utf8"), ambiguous)
    await rename(flat, join(components, "a/card.tsx"))
    await writeFile(join(components, "b/card.tsx"), "other")
    await assert.rejects(run("--skip-cli"), /歧义/)
    await writeFile(view, 'import "@/components/a/card"')
    await run("--skip-cli")
    filenames[0] = "components/card.tsx"
    await rename(join(components, "a/card.tsx"), flat)
    await writeFile(view, ambiguous)
    await run("--skip-cli")
    assert.equal(await readFile(flat, "utf8"), "flat")
    assert.equal(await readFile(view, "utf8"), ambiguous)
})
