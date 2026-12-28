import { types } from "@babel/core"
import { readFileSync } from "node:fs"
import { visitInputs } from "./candidate.mjs"
import { localPath, moduleId, parseSource, reportReview, reviewSource } from "./source-review.mjs"
import { checkTurnWrites } from "./turn-ownership.mjs"
import { code, indexSource, sourceModule, sourceRoots } from "./source-impact.mjs"
import { finishImpact, impactOptions } from "./impact-baseline.mjs"

const serviceFiles = new Set([
    "actions/refund-service", "actions/page-export", "actions/note-service", "auth/session", "ai/service", "ai/settings-service", "datasources/service",
    "datasources/files/import-service", "workspaces/service",
])

const schemaCombinators = new Set(["array", "extend", "safeExtend", "pick", "omit", "partial", "optional", "nullable", "refine", "superRefine", "transform"])

function ownsSchemas(file) {
    return file.includes("/schemas/") || file.startsWith("shared/count-displays/")
}

function derivesSchema(node) {
    const callee = node.callee
    return node.type === "CallExpression" && callee.type === "MemberExpression" && !callee.computed &&
        callee.object.type === "Identifier" && /schema$/i.test(callee.object.name) && schemaCombinators.has(callee.property.name)
}

function isTypeOnly(node) {
    if (node.importKind === "type" || node.exportKind === "type" || node.type === "TSImportType") return true
    return node.specifiers?.length > 0 && node.specifiers.every((item) => item.importKind === "type" || item.exportKind === "type")
}

function onlyServiceTypes(node, module) {
    return isTypeOnly(node) || (module === "auth/session" && node.type === "ImportDeclaration" && node.specifiers.length > 0 &&
        node.specifiers.every((item) => item.importKind === "type" || item.imported?.name === "SESSION_DURATION_MS"))
}

function violation(file, target, node) {
    if (/^(?:quickjs-emscripten(?:-core)?|@jitl\/quickjs[^/]*)(?:\/|$)/.test(target)
        && !file.startsWith("src/app/community/workspaces/runtime/transforms/"))
        return "脚本引擎依赖只能由浏览器专用沙箱加载"
    if (!ownsSchemas(file) && /^zod(?:\/|$)/.test(target) && !isTypeOnly(node))
        return "从协议文件导入已声明的 Schema，Zod 类型可使用 import type"
    if (file.startsWith("shared/") && !target.startsWith("shared/") && target !== "zod")
        return "共享协议只能依赖共享代码和 Zod"
    if (file.startsWith("src/") && target.startsWith("server/")) return "浏览器不能依赖服务端实现"
    if (file.startsWith("server/") && target.startsWith("src/")) return "服务端不能依赖浏览器代码"
    if (file.startsWith("server/") && !file.startsWith("server/datasources/") && target.startsWith("server/datasources/api/"))
        return "接口凭证与传输实现仅由数据源模块持有，跨模块通过服务或装配的写入接口访问"
    if (file.startsWith("server/routes/")) {
        if (file !== "server/routes/index.ts" && target === "fastify" &&
            node.specifiers?.some((item) => item.imported?.name === "FastifyInstance"))
            return "HTTP 处理函数只接收请求、响应和服务。路由在 server/routes/index.ts 注册"
        if (target.startsWith("shared/") || /^(fastify|zod)$/.test(target)) return
        const module = target.replace(/^server\//, "").replace(/\.[jt]sx?$/, "")
        if (/^(routes\/|http\/|errors$)/.test(module)) return
        if (module === "application" || serviceFiles.has(module)) {
            if (!onlyServiceTypes(node, module)) return "HTTP 端点从应用装配接收服务实例"
            return
        }
        return "HTTP 端点只能依赖 HTTP、协议和用例入口"
    }
    if (/^server\/(actions|ai|auth|datasources|workspaces)\//.test(file) &&
        /^(fastify$|@fastify\/|server\/(app(?:lication)?\.[jt]s|routes\/|http\/))/.test(target))
        return "业务模块不能反向依赖 HTTP 或应用装配"
    if (file.startsWith("server/datasources/") && /^server\/(workspaces|actions|ai)\//.test(target))
        return "数据源适配与编译不能依赖工作台、能力目录或助手"
    if (file.startsWith("server/workspaces/") && target.startsWith("server/ai/"))
        return "工作台校验、编辑和执行不能依赖助手会话与模型实现"
    if (file === "server/ai/turn-loop.ts" && /^server\/(?:datasources|workspaces|actions|ai\/(?:provider|schemas|tools))\//.test(target))
        return "会话循环只负责阶段调度，工具、模型与业务执行使用各自的接口"
    if (file === "server/ai/provider.ts" && /^server\/(datasources|workspaces|actions)\//.test(target))
        return "模型适配器只处理模型协议，不能调用数据源、工作台或写入能力"
    if (file.startsWith("server/actions/") && /^server\/(ai|workspaces)\//.test(target))
        return "能力目录不能反向依赖助手或工作台"
    if (/^server\/(actions|ai|workspaces)\//.test(file) && /^server\/datasources\/(catalog|metadata-store|adapters\/|files\/)/.test(target))
        return "跨模块访问数据源必须经过数据源提供的业务接口"
    if (file.startsWith("src/app/community/layout/") && /^src\/app\/community\/(ai|datasources|workspaces)\//.test(target))
        return "布局通过导航类型与页面交互"
    const uiDependency = target.startsWith("src/components/ui/") || /^src\/hooks\/use-(mobile|media-query)(\.ts)?$/.test(target)
    if (file.startsWith("src/components/ui/") && (target.startsWith("shared/") || (target.startsWith("src/") && !uiDependency)))
        return "基础 UI 不能依赖业务组件、工作台协议、应用页面或数据服务"
    if (file.startsWith("src/components/workspace-blocks/") && target.startsWith("src/") &&
        !uiDependency && !target.startsWith("src/components/workspace-blocks/"))
        return "工作台业务组件通过属性接收数据与操作，不能依赖页面、运行时或数据服务"
    if (file.startsWith("src/services/api/") && /^src\/(app|components|stores)\//.test(target))
        return "HTTP 客户端不能依赖页面、组件或 UI 状态"
    if (target.startsWith("tests/")) return "应用模块不能依赖测试环境或测试数据"
}

// Static runtime imports can form initialization cycles. Lazy imports and type edges
// still obey the layer rules but do not initialize the target at module load.
const graph = new Map()
const options = impactOptions(process.argv.slice(2), process.env.SHURIVA_IMPACT_BASE)
// Count callbacks as well as declarations. Size is a review signal, not a layer violation.
const review = []
let errors = 0
visitInputs(".", sourceRoots, file => {
    if (!code(file)) return
    const imports = new Set()
    graph.set(moduleId(file), imports)
    const sourceText = readFileSync(file, "utf8").replaceAll("\r\n", "\n")
    const ast = parseSource(file, sourceText)
    checkTurnWrites(file, ast, (node, message) => {
        console.error(`${file}:${node.loc.start.line}  ${message}`)
        errors++
    })
    const analyze = options ? indexSource : reviewSource
    review.push(analyze(file, sourceText, ast, node => {
        const source = node.type === "TSImportType" ? node.argument : node.source
        const target = source?.type === "StringLiteral" ? source.value : undefined
        let message
        if (target) {
            const dependency = localPath(file, target)
            message = violation(file, dependency, node)
            if ((types.isImportDeclaration(node) || types.isExportNamedDeclaration(node) || types.isExportAllDeclaration(node))
                && !isTypeOnly(node) && sourceModule(dependency)) {
                imports.add(moduleId(dependency))
            }
        }
        else if (/^server\/(workspaces\/editing|datasources\/sql)\//.test(file) &&
            (types.isMemberExpression(node) || types.isOptionalMemberExpression(node)) &&
            ["instruction", "previousInstruction", "conversationId"].includes(node.computed ? node.property.value : node.property.name))
            message = "编辑和 SQL 执行只接收结构化提案，不依赖对话原文"
        else if (!ownsSchemas(file) && derivesSchema(node)) message = "在协议文件中派生 Schema，调用方直接使用命名声明"
        if (message) {
            console.error(`${file}:${node.loc.start.line}  ${message}${target ? ` (${target})` : ""}`)
            errors++
        }
    }))
})
const active = new Set()
const visited = new Set()
function checkCycles(id) {
    if (active.has(id)) {
        const stack = [...active]
        console.error("检测到运行时循环依赖", [...stack.slice(stack.indexOf(id)), id].join(" → "))
        errors++
        return
    }
    if (visited.has(id)) return
    active.add(id)
    for (const target of graph.get(id)) {
        const resolved = graph.has(target) ? target : target + "/index"
        if (graph.has(resolved)) checkCycles(resolved)
    }
    active.delete(id)
    visited.add(id)
}
for (const id of graph.keys()) checkCycles(id)
reportReview(review, process.argv.includes("--details"))
if (errors) process.exitCode = 1
else {
    console.log(`已检查 ${graph.size} 个源码模块的依赖边界、会话状态写入归属和静态运行时循环依赖。`)
    if (options) finishImpact(options, review)
}
