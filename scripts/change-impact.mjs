import { moduleId, needsReview } from "./source-review.mjs"
import { engine, implementation } from "./source-impact.mjs"

// Subtract identical occurrences before pairing edited overloads or callbacks.
function added(before = [], after = [], key = "hash") {
    const counts = new Map()
    for (const item of before) counts.set(item[key], (counts.get(item[key]) ?? 0) + 1)
    return after.filter(item => {
        const count = counts.get(item[key])
        if (!count) return true
        counts.set(item[key], count - 1)
        return false
    })
}

function edits(before, after) {
    const old = added(after, before)
    const current = added(before, after)
    return [...current, ...added(current, old, "name").map(fn => ({ ...fn, removed: true }))]
}

function consumers(before, after, changes) {
    const reverse = new Map()
    for (const files of [before, after]) {
        const ids = new Set([...files.keys()].map(moduleId))
        for (const [file, row] of files) for (const dep of row.dependencies ?? []) {
            const target = ids.has(dep) ? dep : dep + "/index"
            if (!ids.has(target)) continue
            if (!reverse.has(target)) reverse.set(target, new Set())
            reverse.get(target).add(file)
        }
    }
    const seen = new Set(changes)
    const queue = [...seen]
    const direct = []
    for (let i = 0; i < queue.length; i++) {
        for (const caller of reverse.get(moduleId(queue[i])) ?? []) {
            if (seen.has(caller)) continue
            seen.add(caller)
            queue.push(caller)
            if (i < changes.length && after.has(caller)) direct.push(caller)
        }
    }
    return { direct, affected: queue.slice(changes.length).filter(path => after.has(path)) }
}

const checks = [
    [/^server\/ai\//, "生成、修复、对话隔离与请求预算（pnpm test:focus tools failure replay）"],
    [/^server\/datasources\//, "字段授权、多源隔离及 SQL 预检（pnpm test:focus access dialect）"],
    [/^server\/(actions|auth|routes)\//, "身份、授权、写入确认及回执"],
    [/^server\/workspaces\//, "草稿、版本冲突、保存与恢复"],
    [/^shared\//, "协议双端校验与废弃输入拒绝"],
    [/^src\//, "浏览器操作与无关设置保留（pnpm test:browser）"],
    [/\/transforms?[-./]/, "脚本提案、试运行、确认和隔离（pnpm test:browser:transforms）"],
]

export function impact(before, after, kind = "internal") {
    const files = [...new Set([...before.keys(), ...after.keys()])].sort()
    const changes = files.filter(path => before.get(path)?.hash !== after.get(path)?.hash)
    const production = changes.filter(implementation)
    const fresh = production.filter(path => !before.has(path))
    const deleted = production.filter(path => !after.has(path))
    const core = production.filter(engine)
    const tests = changes.filter(path => path.startsWith("tests/"))
    const docs = changes.filter(path => path.startsWith("docs/") || /^(AGENTS|README)\.md$/.test(path))
    const { direct, affected } = consumers(before, after, production)
    const scope = [...production, ...affected]
    const verify = checks.filter(([pattern]) => scope.some(path => pattern.test(path))).map(([, check]) => check)
    if (changes.length) verify.push("按变更复测相关用例，完整回归执行 pnpm check:app")
    const warnings = []
    const functions = [], definitions = [], edges = []
    if (kind !== "system" && production.length - fresh.length > 2) warnings.push("涉及超过两个已有生产文件，请说明需要一起修改的边界。")
    if (core.length) warnings.push("涉及核心调度，请核对同类扩展是否可以留在注册或策略模块。")
    const lists = new Map()
    for (const [file, row] of after) for (const item of row.lists ?? []) {
        if (!lists.has(item.hash)) lists.set(item.hash, [])
        lists.get(item.hash).push(file + ":" + item.line)
    }
    for (const file of production) {
        const prev = before.get(file), next = after.get(file)
        for (const item of edits(prev?.definitions, next?.definitions)) definitions.push({ file, ...item })
        for (const fn of edits(prev?.functions, next?.functions)) {
            functions.push({ file, ...fn })
            if (!fn.removed && needsReview(fn)) warnings.push(file + ":" + fn.line + " 长函数或多分支，请复核职责。")
        }
        for (const dep of next?.dependencies ?? []) if (!prev?.dependencies.includes(dep)) edges.push([file, dep])
        for (const item of added(prev?.conditions, next?.conditions)) {
            warnings.push(file + ":" + item.line + " 新增按输入文本判断的条件，请复核是否属于具体业务。")
        }
        for (const item of added(prev?.lists, next?.lists)) {
            const matches = lists.get(item.hash)
            if (matches.length > 1) warnings.push("疑似重复的枚举或能力名单 " + matches.join("、"))
        }
    }
    if ((kind === "parameter" || kind === "rule") && (functions.length + definitions.length > 1 || production.length > 1)) {
        warnings.push("单项变更触及多个定义或文件，请确认是否可收敛到一个权威定义。")
    }
    if (kind === "tool" && core.length) warnings.push("普通工具应能独立登记，请说明修改调度的原因。")
    if (kind === "system") warnings.push("跨系统变更，请分开说明各边界的必要性与验收结果。")
    return { changes, production, fresh, deleted, core, tests, docs, functions, definitions, edges, direct, affected, verify,
        warnings: [...new Set(warnings)] }
}

export function reportImpact(before, after, options) {
    const result = impact(before, after, options.kind)
    const { changes, production, fresh, deleted, core, tests, docs, functions, definitions, edges, direct, affected, verify, warnings } = result
    console.log(`实际修改 ${changes.length} 个文件。已有生产文件 ${production.length - fresh.length}（含删除 ${deleted.length}），新增生产文件 ${fresh.length}，` +
        `函数变动 ${functions.length}，模块定义变动 ${definitions.length}，核心调度文件 ${core.length}，新增依赖边 ${edges.length}，测试 ${tests.length}，文档 ${docs.length}。`)
    const visible = items => options.details ? items : items.slice(0, 30)
    for (const file of visible(changes)) {
        console.log(!after.has(file) ? "-" : !before.has(file) ? "+" : "~", file)
    }
    for (const fn of visible([...functions, ...definitions])) console.log(fn.removed ? "删除" : "变动", fn.file + ":" + fn.line, fn.name)
    for (const [file, target] of visible(edges)) console.log("新增依赖", file, "→", target)
    console.log("潜在影响（含类型和延迟导入）", affected.length, "个其他模块，其中直接依赖", direct.length, "个。")
    if (direct.length) console.log("直接依赖", visible(direct).join("、"))
    if (affected.length > direct.length) console.log("间接依赖", visible(affected.slice(direct.length)).join("、"))
    for (const check of verify) console.log("待验证", check)
    for (const message of visible(warnings)) console.log("建议复核", message)
    if (!options.details && [changes, [...functions, ...definitions], edges, affected, warnings].some(items => items.length > 30))
        console.log("每组最多列出 30 项，使用 --details 查看全部。")
}
