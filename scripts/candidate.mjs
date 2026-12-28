import { createHash } from "node:crypto"
import { readFileSync, readdirSync, lstatSync } from "node:fs"
import { join } from "node:path"

export const inputs = [
    "src", "public", "server", "shared", "scripts", "tests", "types", "patches",
    "index.html", "package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "vite.config.ts",
    "tsconfig.json", "tsconfig.app.json", "tsconfig.node.json", ".oxlintrc.json",
    ".dockerignore", "Dockerfile", "compose.yaml", ".github/workflows",
]

export const privateInput = file => file === "node_modules" || file.startsWith(".env")

export function visitInputs(root, paths, consume) {
    function visit(name, artifact) {
        const path = join(root, name)
        const stat = lstatSync(path)
        if (stat.isDirectory()) {
            for (const file of readdirSync(path).sort()) {
                const privatePath = privateInput(file)
                if (artifact && privatePath) throw new Error("构建产物包含环境文件或依赖目录。")
                if (!artifact && (privatePath || file.endsWith(".tsbuildinfo"))) continue
                visit(name + "/" + file, artifact)
            }
        } else {
            if (!stat.isFile()) throw new Error("候选文件必须为普通文件")
            consume(name, path)
        }
    }
    for (const file of [...paths].sort()) visit(file, file === "dist" || file === "dist-server")
}

export function fingerprint(root, paths = inputs) {
    const hash = createHash("sha256")
    visitInputs(root, paths, (name, path) => {
        const digest = createHash("sha256").update(readFileSync(path)).digest("hex")
        hash.update(JSON.stringify([name, digest]))
    })
    return hash.digest("hex")
}

export const checks = [
    ["check:container:static"], ["lint"], ["typecheck"], ["build:app"], ["check:build"],
    ["check:recovery"], ["check:load"], ["check:capacity"],
    ["eval:workspace-prompt", "--toolbox", "--check-fixtures"],
    ["eval:workspace-prompt", "--release", "all", "--check-fixtures", "--jobs", "2"],
]

export function verifyCandidate(root, execute) {
    const input = fingerprint(root)
    const completed = []
    let artifacts
    const build = () => fingerprint(root, ["dist", "dist-server"])
    for (const args of checks) {
        const step = args.join(" ")
        const start = Date.now()
        const status = execute(args)
        if (status !== 0) throw new Error("候选检查未通过 " + step)
        if (args[0] === "build:app") artifacts = build()
        completed.push({ step, durationMs: Date.now() - start })
    }
    if (fingerprint(root) !== input || !artifacts || build() !== artifacts) {
        throw new Error("检查期间源码、测试基准或产物发生变化，请重新运行候选检查。")
    }
    return { input, artifacts, completed, scope: "engineering", releaseApproved: false }
}
