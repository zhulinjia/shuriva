import { parse, type ArrowFunctionExpression, type Expression, type FunctionDeclaration, type FunctionExpression } from "acorn"
import type { EntryError } from "./protocol"

type Entry = FunctionDeclaration | FunctionExpression | ArrowFunctionExpression
type Prepared = { program: string } | { error: EntryError | "syntax_invalid" }
const options = { ecmaVersion: "latest", sourceType: "script" } as const

function prepare(fn: Entry, program: string): Prepared {
    return fn.async || fn.generator ? { error: "entry_async" } : { program }
}

// A bare anonymous function needs expression context. Accept only that expression,
// including surrounding comments and trailing semicolons, never a partial parse.
function anonymous(source: string): Prepared {
    const program = "0,\n" + source
    const body = parse(program, options).body.filter((node) => node.type !== "EmptyStatement")
    const first = body[0]
    if (body.length === 1 && first?.type === "ExpressionStatement" && first.expression.type === "SequenceExpression") {
        const parts = first.expression.expressions
        const fn = parts[1]
        if (parts.length === 2 && fn?.type === "FunctionExpression") return prepare(fn, program)
    }
    return { error: "syntax_invalid" }
}

type Binding = FunctionDeclaration | Expression | null | undefined

function isFunction(node: Binding): node is Entry {
    return node?.type === "FunctionDeclaration" || node?.type === "FunctionExpression" || node?.type === "ArrowFunctionExpression"
}

function declarations(source: string): Prepared {
    const body = parse(source, options).body.filter((node) => node.type !== "EmptyStatement")
    const bindings = new Map<string, Binding>()
    const last = body.at(-1)
    let expression: Entry | undefined
    for (const node of body) {
        if (node.type === "FunctionDeclaration") bindings.set(node.id.name, node)
        if (node.type === "VariableDeclaration") {
            for (const { id, init } of node.declarations) {
                if (id.type === "Identifier") bindings.set(id.name, init)
            }
        }
        if (node.type !== "ExpressionStatement") continue
        const value = node.expression
        if (isFunction(value)) {
            if (node !== last) return { error: "entry_ambiguous" }
            expression = value
        }
        if (value.type !== "AssignmentExpression" || value.operator !== "=") continue
        const target = value.left
        if (target.type === "Identifier" && bindings.has(target.name)) bindings.set(target.name, value.right)
        if (target.type === "MemberExpression" && target.object.type === "Identifier" && target.object.name === "globalThis") {
            const key = target.property
            const name = !target.computed && key.type === "Identifier" ? key.name : key.type === "Literal" ? key.value : undefined
            if (name === "transform") bindings.set(name, value.right)
        }
    }

    // A saved entry can be bound dynamically (for example with bind()). Never
    // substitute a helper for it. QuickJS checks dynamic values at trial time.
    let name: string
    if (bindings.has("transform")) name = "transform"
    else if (expression) return prepare(expression, source)
    else if (last?.type === "ExpressionStatement" && last.expression.type === "Identifier") name = last.expression.name
    else {
        const candidates = [...bindings].filter(([, value]) => isFunction(value))
        if (candidates.length > 1) return { error: "entry_ambiguous" }
        if (!candidates.length) return { error: "entry_missing" }
        name = candidates[0]![0]
    }
    const fn = bindings.get(name)
    const program = source + "\n;" + name
    if (isFunction(fn)) return prepare(fn, program)
    if (!fn || fn.type === "Literal" || fn.type === "ObjectExpression" || fn.type === "ArrayExpression") {
        return { error: "entry_missing" }
    }
    return { program }
}

// Once per Worker batch. Only QuickJS compiles or runs the resulting program.
// Tokens, parser diagnostics and the prepared source never leave the Worker.
export function prepareEntry(source: string): Prepared {
    try {
        return declarations(source)
    } catch {
        try {
            return anonymous(source)
        } catch {
            return { error: "syntax_invalid" }
        }
    }
}
