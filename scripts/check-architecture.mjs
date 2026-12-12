import { parseSync, types } from "@babel/core"
import { readdirSync, readFileSync } from "node:fs"
import { posix } from "node:path"

function localPath(file, specifier) {
    if (specifier.startsWith("@/")) return posix.join("src", specifier.slice(2))
    if (specifier.startsWith("@shared/")) return posix.join("shared", specifier.slice(8))
    if (specifier.startsWith(".")) return posix.join(posix.dirname(file), specifier)
    return specifier
}

const serviceFiles = new Set([
    "auth/session", "ai/service", "ai/settings-service", "datasources/service",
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
    if (!ownsSchemas(file) && /^zod(?:\/|$)/.test(target) && !isTypeOnly(node))
        return "从协议文件导入已声明的 Schema，Zod 类型可使用 import type"
    if (file.startsWith("shared/") && !target.startsWith("shared/") && target !== "zod")
        return "共享协议只能依赖共享代码和 Zod"
    if (file.startsWith("src/") && target.startsWith("server/")) return "浏览器不能依赖服务端实现"
    if (file.startsWith("server/") && target.startsWith("src/")) return "服务端不能依赖浏览器代码"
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
    if (/^server\/(ai|auth|datasources|workspaces)\//.test(file) &&
        /^(fastify$|@fastify\/|server\/(app(?:lication)?\.[jt]s|routes\/|http\/))/.test(target))
        return "业务模块不能反向依赖 HTTP 或应用装配"
    if (file.startsWith("server/datasources/") && target.startsWith("server/workspaces/"))
        return "数据源通过注入的引用查询访问工作台"
    if (/^server\/(ai|workspaces)\//.test(file) && /^server\/datasources\/(catalog|metadata-store|adapters\/|files\/)/.test(target))
        return "跨模块访问数据源必须经过数据源提供的业务接口"
    if (file.startsWith("src/app/community/layout/") && /^src\/app\/community\/(ai|datasources|workspaces)\//.test(target))
        return "布局通过导航类型与页面交互"
    if (file.startsWith("src/app/community/workspaces/displays/") && target.startsWith("src/app/community/workspaces/runtime/"))
        return "展示组件由工作台运行时调用"
    if (file.startsWith("src/services/api/") && /^src\/(app|components|stores)\//.test(target))
        return "HTTP 客户端不能依赖页面、组件或 UI 状态"
    if (file.startsWith("src/app/community/") && /^src\/(services\/mock|stores\/demo-store)/.test(target))
        return "Community 功能应通过真实服务获取数据"
}

let errors = 0
for (const root of ["src", "server", "shared"]) {
    for (const entry of readdirSync(root, { recursive: true })) {
        if (!/\.[cm]?[jt]sx?$/.test(entry)) continue
        const file = posix.join(root, entry.replaceAll("\\", "/"))
        const ast = parseSync(readFileSync(file, "utf8"), {
            configFile: false, babelrc: false, filename: file,
            parserOpts: { plugins: ["typescript", "jsx"], createImportExpressions: true },
        })
        types.traverseFast(ast, (node) => {
            const source = node.type === "TSImportType" ? node.argument : node.source
            const target = source?.type === "StringLiteral" ? source.value : undefined
            let message
            if (target) message = violation(file, localPath(file, target), node)
            else if (!ownsSchemas(file) && derivesSchema(node)) message = "在协议文件中派生 Schema，调用方直接使用命名声明"
            if (message) {
                console.error(`${file}:${node.loc.start.line}  ${message}${target ? ` (${target})` : ""}`)
                errors++
            }
        })
    }
}
if (errors) process.exitCode = 1
