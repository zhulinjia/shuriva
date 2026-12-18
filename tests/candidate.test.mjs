import assert from "node:assert/strict"
import { test } from "node:test"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { verifyCandidate, checks, inputs } from "../scripts/candidate.mjs"

function fixture(t) {
    const root = mkdtempSync(join(tmpdir(), "shuriva-candidate-"))
    t.after(() => rmSync(root, { recursive: true, force: true }))
    for (const name of [...inputs, "dist", "dist-server"]) {
        if (name.includes(".") && !name.includes("/")) writeFileSync(join(root, name), name)
        else mkdirSync(join(root, name), { recursive: true })
    }
    return root
}

test("engineering evidence excludes instance data and is never a release approval", t => {
    const root = fixture(t)
    const first = verifyCandidate(root, () => 0)
    writeFileSync(join(root, ".env"), "ignored")
    const second = verifyCandidate(root, () => 0)
    assert.equal(first.input, second.input)
    assert.equal(first.releaseApproved, false)
    assert.deepEqual(first.completed.map(x => x.step), checks.map(x => x.join(" ")))
    assert.ok(checks.filter(args => args[0] === "eval:workspace-prompt").every(args => args.includes("--check-fixtures")))
})

test("stop after nonzero or interrupted commands, and reject different source or distribution at finish", t => {
    const root = fixture(t)
    for (const code of [null, 1]) {
        let runs = 0
        assert.throws(() => verifyCandidate(root, () => { runs++; return code }), /未通过/)
        assert.equal(runs, 1)
    }
    for (const path of ["shared", "tests", ".github/workflows", "dist", "dist-server"]) {
        assert.throws(() => verifyCandidate(root, ([step]) => {
            if (step === "check:recovery") writeFileSync(join(root, path, path === "dist" ? "changed.tsbuildinfo" : "changed.js"), "changed")
            return 0
        }), /发生变化/)
    }
})

test("reject environment files and dependencies in built artifacts without hashing them", t => {
    for (const name of ["dist", "dist-server"]) {
        for (const file of [".env.local", "node_modules"]) {
            const root = fixture(t)
            const item = join(root, name, file)
            if (file === "node_modules") mkdirSync(item)
            else writeFileSync(item, "unexpected")
            assert.throws(() => verifyCandidate(root, () => 0), /构建产物包含/)
        }
    }
})
