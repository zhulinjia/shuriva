import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { parseArgs } from "node:util"
import { inputs, privateInput, visitInputs } from "./candidate.mjs"
import { code, digest, indexSource, sourceModule } from "./source-impact.mjs"
import { reportImpact } from "./change-impact.mjs"

const paths = [...inputs, "README.md", "docs", "AGENTS.md"]
const indexed = name => code(name) && sourceModule(name)
const normalize = bytes => bytes.toString("utf8").replaceAll("\r\n", "\n")

// Inspect prior blobs, never execute or check out code from the base revision.
// Untracked inputs have no tree entry. Deleted modules retain their old edges.
function revision(base, current) {
    const git = (args, input) => execFileSync("git", ["-c", "core.safecrlf=false", ...args], { input, maxBuffer: 64 * 1024 * 1024 })
    const ref = git(["rev-parse", "--verify", "--end-of-options", base + "^{commit}"]).toString().trim()
    const changed = new Set(git(["diff", "--name-only", "--no-renames", "--no-ext-diff", "-z", ref, "--", ...paths]).toString().split("\0"))
    const tree = git(["ls-tree", "-rz", ref, "--", ...paths]).toString().split("\0").filter(Boolean)
    const before = new Map()
    const prior = []
    for (const entry of tree) {
        const path = entry.slice(entry.indexOf("\t") + 1)
        if (path.split("/").some(privateInput) || path.endsWith(".tsbuildinfo")) continue
        if (current.has(path) && !changed.has(path)) before.set(path, current.get(path))
        else if (indexed(path) && entry.startsWith("100")) prior.push([path, entry.split("\t")[0].split(" ")[2]])
        else before.set(path, { hash: "changed" })
    }
    if (prior.length) {
        const blobs = git(["cat-file", "--batch"], prior.map(([, id]) => id + "\n").join(""))
        let offset = 0
        for (const [path, id] of prior) {
            const end = blobs.indexOf(10, offset)
            const [hash, type, size] = blobs.toString("ascii", offset, end).split(" ")
            if (hash !== id || type !== "blob" || !/^\d+$/.test(size)) throw new Error("无法读取基线文件 " + path)
            offset = end + 1 + Number(size)
            before.set(path, indexSource(path, normalize(blobs.subarray(end + 1, offset))))
            offset++
        }
    }
    return before
}

export function impactOptions(args, ciBase) {
    if (!args.includes("--impact")) return ciBase ? { base: ciBase } : undefined
    const options = { save: { type: "string" }, from: { type: "string" }, base: { type: "string" }, kind: { type: "string" }, details: { type: "boolean" } }
    const { values } = parseArgs({ args: args.filter(a => a !== "--impact"), options })
    if ([values.save, values.from, values.base].filter(v => v !== undefined).length > 1) throw new Error("--save、--from、--base 只能选一个")
    if (values.kind !== undefined && !["parameter", "rule", "internal", "extension", "tool", "system"].includes(values.kind))
        throw new Error("变更种类可选 parameter、rule、internal、extension、tool、system")
    const label = values.save ?? values.from
    if (label !== undefined && !/^[\w-]{1,64}$/.test(label)) throw new Error("基线名仅支持字母、数字、下划线和连字符")
    return values
}

export function finishImpact(options, review) {
    const files = new Map(review.map(row => [row.file, row]))
    visitInputs(".", paths.filter(path => existsSync(path)), (name, path) => {
        if (!files.has(name)) files.set(name, { hash: digest(readFileSync(path)) })
    })
    const path = "coverage/impact/" + (options.save ?? options.from) + ".json"
    if (options.save) {
        mkdirSync("coverage/impact", { recursive: true })
        writeFileSync(path, JSON.stringify({ version: 1, files: [...files] }), { flag: "wx" })
        console.log("已保存本地变更基线", path)
        return
    }
    if (options.from) {
        const saved = JSON.parse(readFileSync(path, "utf8"))
        if (saved.version !== 1) throw new Error("基线格式不符，请重新保存。")
        reportImpact(new Map(saved.files), files, options)
    } else {
        reportImpact(revision(options.base ?? "HEAD", files), files, options)
    }
}
