import { parseSync, types } from "@babel/core"
import { posix } from "node:path"

export function parseSource(file, text) {
    return parseSync(text, {
        configFile: false, babelrc: false, filename: file,
        parserOpts: { plugins: ["typescript", "jsx"], createImportExpressions: true },
    })
}

export function localPath(file, specifier) {
    if (specifier.startsWith("@/")) return posix.join("src", specifier.slice(2))
    if (specifier.startsWith("@shared/")) return posix.join("shared", specifier.slice(8))
    if (specifier.startsWith(".")) return posix.join(posix.dirname(file), specifier)
    return specifier
}

export const moduleId = path => path.replace(/\.[cm]?[jt]sx?$/, "")
export const needsReview = ({ span, branches }) => span > 80 || branches >= 20

// Count decisions in their own function, never in the enclosing declaration as well.
const decisions = new Set(["IfStatement", "ConditionalExpression", "SwitchCase", "SwitchStatement", "CatchClause"])

export function reviewSource(file, source, ast, inspect) {
    const functions = []
    function visit(node, owner, parent) {
        if (types.isFunction(node)) {
            owner = { line: node.loc.start.line, span: node.loc.end.line - node.loc.start.line, branches: 0 }
            functions.push(owner)
        }
        inspect?.(node, parent, owner)
        if (owner && decisions.has(node.type)) owner.branches++
        for (const key of types.VISITOR_KEYS[node.type] ?? []) {
            const child = node[key]
            if (Array.isArray(child)) {
                for (const entry of child) if (entry) visit(entry, owner, node)
            } else if (child) visit(child, owner, node)
        }
    }
    visit(ast)
    const lines = source.split(/\r?\n/).filter(line => line.trim()).length
    return { file, lines, functions }
}

export function reportReview(files, details) {
    const functions = files.flatMap(item => item.functions)
    for (const { file, lines, functions } of files) {
        if (details && lines > 300) console.log(`${file}  非空行 ${lines}`)
        for (const { line, span, branches } of functions) {
            if (span > 120 || details && needsReview({ span, branches })) {
                console.log(`${file}:${line}  函数跨度 ${span} 行，分支 ${branches} 处，建议复核职责。`)
            }
        }
    }
    const count = limit => functions.filter(fn => fn.span > limit).length
    console.log(`全项目 ${files.length} 个模块，超过 300 个非空行的文件 ${files.filter(f => f.lines > 300).length} 个。`)
    console.log(`函数跨度超过 80 行 ${count(80)} 个，超过 120 行 ${count(120)} 个，分支至少 20 处 ${functions.filter(fn => fn.branches >= 20).length} 个。`)
}
