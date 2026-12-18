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
    let indirectAssignment = false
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
            return prepare(value, source)
        }
        if (value.type !== "AssignmentExpression" || value.operator !== "=") continue
        const target = value.left
        if (target.type === "Identifier" && bindings.has(target.name)) bindings.set(target.name, value.right)
        else indirectAssignment = true
    }

    // An explicit final name also supports a bound function or factory result.
    // Only the isolated guest can verify dynamically produced values.
    if (last?.type === "ExpressionStatement" && last.expression.type === "Identifier") {
        const fn = bindings.get(last.expression.name)
        if (isFunction(fn)) return prepare(fn, source)
        if (!fn || fn.type === "Literal" || fn.type === "ObjectExpression" || fn.type === "ArrayExpression") {
            return { error: "entry_missing" }
        }
        return { program: source }
    }
    // Never infer a helper when a second entry might be created indirectly.
    const candidates = [...bindings].filter((pair): pair is [string, Entry] => isFunction(pair[1]))
    const candidate = candidates[0]
    if (!candidate) return { error: "entry_missing" }
    if (indirectAssignment || candidates.length > 1 || [...bindings.values()].some((fn) => fn?.type === "CallExpression")) {
        return { error: "entry_ambiguous" }
    }
    return prepare(candidate[1], source + "\n;" + candidate[0])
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
