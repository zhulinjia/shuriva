import { types } from "@babel/core"
import { createHash } from "node:crypto"
import { localPath, moduleId, parseSource, reviewSource } from "./source-review.mjs"

export const digest = data => createHash("sha256").update(data).digest("hex")
export const sourceRoots = ["src", "server", "shared"]
export const sourceModule = file => sourceRoots.some(root => file.startsWith(root + "/"))
export const implementation = file => sourceModule(file) || file.startsWith("public/")
export const code = file => /\.[cm]?[jt]sx?$/.test(file)
export const engine = file => /^server\/ai\/turn-(loop|decision|execution)\.ts$/.test(file)

function literalList(node) {
    const values = types.isArrayExpression(node) ? node.elements :
        types.isTSUnionType(node) ? node.types.map(type => type.literal) : undefined
    if (!values || values.length < 3 || !values.every(v => types.isStringLiteral(v))) return
    return digest(JSON.stringify(values.map(v => v.value).sort()))
}

function predicate(node) {
    if (types.isIfStatement(node) || types.isConditionalExpression(node)) return node.test
    if (types.isSwitchStatement(node)) return node.discriminant
    if (types.isLogicalExpression(node)) return node.left
    if (types.isCallExpression(node) && types.isMemberExpression(node.callee) &&
        ["test", "match", "includes", "startsWith", "endsWith"].includes(node.callee.property.name)) return node
}

// Keep hashes and positions only. A changed callback must not also count
// as a rewrite of all enclosing functions.
export function indexSource(file, source, ast = parseSource(file, source), inspect) {
    const dependencies = new Set()
    const definitions = [], lists = [], conditions = [], stack = [], classes = []
    const isEngine = engine(file)
    function finish() {
        const { start, end, parts, fn, binding } = stack.pop()
        fn.hash = digest(JSON.stringify([binding, parts.join("") + source.slice(start, end)]))
    }
    const review = reviewSource(file, source, ast, (node, parent, owner) => {
        inspect?.(node)
        const target = node.type === "TSImportType" ? node.argument : node.source
        if (types.isStringLiteral(target)) {
            const path = localPath(file, target.value)
            dependencies.add(sourceModule(path) ? moduleId(path) : path)
        }
        const list = literalList(node)
        if (list) lists.push({ hash: list, line: node.loc.start.line })
        const test = isEngine && predicate(node)
        if (test) {
            const text = source.slice(test.start, test.end)
            if (/\b(instruction|previousInstruction|userInput|userMessage|prompt)\b/.test(text) && /['"`/]/.test(text)) {
                conditions.push({ hash: digest(text), line: test.loc.start.line })
            }
        }
        if (types.isClass(node)) classes.push(node)
        if (!owner && types.isVariableDeclarator(node) && types.isIdentifier(node.id) && !types.isFunction(node.init)) {
            owner = { name: node.id.name, line: node.loc.start.line }
            definitions.push(owner)
        } else if (types.isFunction(node)) {
            owner.name = parent.id?.name ?? parent.key?.name ?? node.id?.name ?? node.key?.id?.name ?? node.key?.name ?? "(回调)"
        } else return
        while (stack.length && stack.at(-1).end <= node.start) finish()
        const outer = stack.at(-1)
        if (outer) {
            outer.parts.push(source.slice(outer.start, node.start), "<function>")
            outer.start = node.end
        }
        while (classes.length && classes.at(-1).end <= node.start) classes.pop()
        const binding = [classes.at(-1)?.id?.name, ...stack.map(item => item.fn.name), owner.name]
        stack.push({ fn: owner, binding, start: node.start, end: node.end, parts: [] })
    })
    while (stack.length) finish()
    return { ...review, hash: digest(source), definitions, dependencies: [...dependencies], lists, conditions }
}
