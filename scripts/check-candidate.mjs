import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { verifyCandidate } from "./candidate.mjs"

const root = fileURLToPath(new URL("..", import.meta.url))
const runner = process.env.npm_execpath
if (!runner || process.argv.length !== 2) throw new Error("请使用 pnpm check:candidate，不接受附加参数。")

const result = verifyCandidate(root, args => {
    console.log("开始候选检查", args.join(" "))
    const options = { cwd: root, stdio: "inherit" }
    const child = /\.[cm]?js$/i.test(runner)
        ? spawnSync(process.execPath, [runner, ...args], options)
        : spawnSync(runner, args, options)
    if (child.error) throw child.error
    return child.status
})
console.log(JSON.stringify(result))
