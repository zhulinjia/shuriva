import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test, { type TestContext } from "node:test"
import { fileURLToPath } from "node:url"

function fixture(t: TestContext) {
    const root = mkdtempSync(join(tmpdir(), "shuriva-architecture-"))
    t.after(() => rmSync(root, { recursive: true, force: true }))
    for (const directory of ["src/app/community", "server/ai", "shared", "tests", "docs"])
        mkdirSync(join(root, directory), { recursive: true })
    const script = fileURLToPath(new URL("../../scripts/check-architecture.mjs", import.meta.url))
    const env = { ...process.env }
    delete env.SHURIVA_IMPACT_BASE
    const check = (...args: string[]) => spawnSync(process.execPath, [script, ...args], { cwd: root, encoding: "utf8", env })
    return { root, check, write: (name: string, text: string) => writeFileSync(join(root, name), text) }
}

test("architecture check rejects runtime cycles and fixture dependencies, but allows lazy and type-only edges", (t) => {
    const { root, check } = fixture(t)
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
    writeFileSync(join(root, "shared/deep.ts"), callback(80) + callback(81))
    writeFileSync(join(root, "shared/exact.ts"), "// line\n\n".repeat(300))
    writeFileSync(join(root, "server/large.ts"), "// line\n\n".repeat(301))
    const decisions = "if (value) return;".repeat(20)
    writeFileSync(join(root, "server/review.ts"), "function outer(){if(value) return;return ()=>{" + decisions + "}}")
    const detail = check("--details")
    assert.equal(detail.status, 0, detail.stderr)
    assert.match(detail.stdout, /shared\/deep.ts:82 +函数跨度 81 行/)
    assert.doesNotMatch(detail.stdout, /函数跨度 80 行/)
    assert.match(detail.stdout, /server\/review.ts:1 +函数跨度 0 行，分支 20 处/)
    assert.match(detail.stdout, /分支至少 20 处 1 个/)
    assert.match(detail.stdout, /server\/large.ts +非空行 301/)
    assert.doesNotMatch(detail.stdout, /shared\/exact.ts/)
    writeFileSync(b, 'import "./a.js"')
    writeFileSync(join(root, "src/app/community/client.ts"), 'export const load = () => import("../../../tests/browser-fixture")')
    writeFileSync(join(root, "server/caller.ts"), 'import "./datasources/api/transport.js"')
    const invalid = check()
    assert.equal(invalid.status, 1)
    assert.match(invalid.stderr, /server\/caller.ts:1/)
    assert.match(invalid.stderr, /src\/a → src\/b → src\/a|src\/b → src\/a → src\/b/)
    assert.match(invalid.stderr, /community\/client.ts:1/)
})

test("typed Turn writes follow the owner, including aliases, without reserving property names on other objects", t => {
    const { check, write } = fixture(t)
    const header = 'import type { Turn as State } from "./turn-state.js"\n'
    write("server/ai/turn-privacy.ts", header + "function mark(ctx: State) { ctx.privateContext = true }")
    write("server/ai/service.ts", header + `
        function inspect(ctx: State) {
            const other = { privateContext: false }
            other.privateContext = true
            function nested(ctx: Other) { ctx.targets = [] }
            function unrelated(ctx: State["context"]) { ctx.taskProgress = undefined }
            function narrowed(ctx: Pick<State, "context"> & { taskProgress?: number }) { ctx.taskProgress = 2 }
            function replaced(ctx: Omit<State, "taskProgress" | "targets"> & { targets?: number }) { ctx.targets = 2 }
            return ctx.publicTaskProgress
        }`)
    const valid = check()
    assert.equal(valid.status, 0, valid.stderr)
    write("server/ai/turn-loop.ts", header + `
        function update(ctx: State) {
            const alias = ctx
            alias.privateContext = true
            delete ctx["publicTaskProgress"]
            ;(ctx as State).deliveryRequired ??= true
            ++ctx.reviewRevision
            ;({ targets: ctx.targets } = data)
            Object.assign(ctx, { reviewedDraft: undefined })
            Reflect.set(ctx, "checkpoint", value)
        }
        function restricted(ctx: Pick<State, "taskProgress" | "context">) { ctx.taskProgress = undefined }`)
    const result = check()
    assert.equal(result.status, 1)
    assert.match(result.stderr, /Turn\.taskProgress /)
    for (const field of ["privateContext", "publicTaskProgress", "deliveryRequired", "reviewRevision", "targets", "reviewedDraft", "checkpoint"])
        assert.ok(result.stderr.includes("Turn." + field + " "), result.stderr)
})

test("worktree impact separates changes from prior, lazy and type consumers and never records literal payloads", t => {
    const { root, check, write } = fixture(t)
    const rule = (n: number) => `export function render() { return values.map(item => item + ${n}) }`
    write("shared/rule.ts", rule(1))
    write("shared/old.ts", "export const removed = () => 1")
    write("shared/modes.ts", 'export const modes = ["alpha","beta","private-literal"]')
    write("src/browser.ts", 'export const load = () => import("@shared/rule")')
    write("src/widget.ts", 'import type { Shape } from "./browser.js"')
    write("server/read.ts", 'export { removed } from "../shared/old.js"')
    write("server/ai/turn-loop.ts", 'export const run = () => 1')
    write("server/.env.local.ts", "not a source file: private-config")
    mkdirSync(join(root, "src/node_modules"))
    write("src/node_modules/ignored.js", "not a source file: private-config")
    write("shared/labels.ts", "export const left = () => 1, right = () => 2")
    const saved = check("--impact", "--save", "work")
    assert.equal(saved.status, 0, saved.stderr)
    const snapshot = readFileSync(join(root, "coverage/impact/work.json"), "utf8")
    assert.doesNotMatch(snapshot, /private-literal|private-config|\.env|values\.map/)
    assert.notEqual(check("--impact", "--save", "work").status, 0)
    assert.notEqual(check("--impact", "--from", "../work").status, 0)
    write("shared/rule.ts", "\n" + rule(2))
    write("shared/labels.ts", "export const left = () => 2, right = () => 1")
    write("server/ai/turn-loop.ts", 'export const run = () => { if (ctx.instruction.includes("private-literal")) return 1 }')
    unlinkSync(join(root, "shared/old.ts"))
    write("src/added.ts", 'import "@shared/rule"; const modes = ["private-literal","beta","alpha"]')
    write("tests/check.ts", "test()")
    write("docs/check.md", "notes")
    const result = check("--impact", "--from", "work", "--kind", "rule")
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /实际修改 7 个文件。已有生产文件 4（含删除 1），新增生产文件 1，函数变动 5，模块定义变动 1/)
    assert.match(result.stdout, /核心调度文件 1，新增依赖边 1，测试 1，文档 1/)
    assert.match(result.stdout, /潜在影响.*3 个其他模块，其中直接依赖 2 个/)
    assert.match(result.stdout, /间接依赖 src\/widget.ts/)
    for (const expected of ["src/widget.ts", "server/read.ts", "src/browser.ts", "输入文本", "重复的枚举", "权威定义", "待验证"])
        assert.ok(result.stdout.includes(expected), result.stdout)
    assert.doesNotMatch(result.stdout, /private-literal|变动 shared\/rule.ts:\d+ render/)
})
