import { traverse, types } from "@babel/core"
import { localPath, moduleId } from "./source-review.mjs"

// TurnFailures, TurnProgress and ProposalStore already own private fields.
// These fields are shared on Turn and still need a write boundary.
const owners = new Map()
for (const [file, fields] of Object.entries({
    "turn-privacy": ["privateContext"],
    "task-delivery": ["taskProgress", "publicTaskProgress", "checkpoint", "targetCoverage"],
    "delivery-goal": ["delivery", "deliveryRequired", "dictionaryTargets", "targets"],
    "delivery-review": ["review", "reviewedDraft", "reviewedEffects", "reviewRevision"],
})) for (const field of fields) owners.set(field, "server/ai/" + file + ".ts")

function unwrap(node) {
    while (types.isTSAsExpression(node) || types.isTSNonNullExpression(node) || types.isTSTypeAssertion(node)) node = node.expression
    return node
}

function turnType(type, scope, file, field) {
    if (types.isTSIntersectionType(type)) return type.types.some(value => turnType(value, scope, file, field))
    if (!types.isTSTypeReference(type) || !types.isIdentifier(type.typeName)) return false
    const name = type.typeName.name
    const specifier = scope.getBinding(name)?.path
    if (specifier?.isImportSpecifier()) return specifier.node.imported.name === "Turn" &&
        moduleId(localPath(file, specifier.parent.source.value)) === "server/ai/turn-state"
    if (specifier || !["Pick", "Omit", "Partial", "Readonly", "Required"].includes(name)) return false
    const [source, keys] = type.typeParameters?.params ?? []
    if (name === "Pick" || name === "Omit") {
        const selected = types.isTSUnionType(keys) ? keys.types : [keys]
        if (!selected.every(key => types.isTSLiteralType(key) && types.isStringLiteral(key.literal))) return false
        if (selected.some(key => key.literal.value === field) !== (name === "Pick")) return false
    }
    return turnType(source, scope, file, field)
}

function isTurn(path, value, file, field, seen = new Set()) {
    const node = unwrap(value)
    if (!types.isIdentifier(node)) return false
    const binding = path.scope.getBinding(node.name)
    if (!binding || seen.has(binding)) return false
    seen.add(binding)
    const type = binding.identifier.typeAnnotation?.typeAnnotation
    if (turnType(type, binding.path.scope, file, field)) return true
    return binding.constant && binding.path.isVariableDeclarator() && types.isIdentifier(binding.path.node.id) &&
        isTurn(binding.path, binding.path.node.init, file, field, seen)
}

function keyOf(node) {
    return node.computed ? node.property.value : node.property.name
}

function* targets(node) {
    const value = unwrap(node)
    if (types.isMemberExpression(value)) yield value
    if (types.isAssignmentPattern(value)) yield* targets(value.left)
    if (types.isRestElement(value)) yield* targets(value.argument)
    if (types.isArrayPattern(value)) for (const part of value.elements) yield* targets(part)
    if (types.isObjectPattern(value)) for (const part of value.properties) yield* targets(part.value ?? part)
}

export function checkTurnWrites(file, ast, report) {
    if (!ast.program.body.some(n => types.isImportDeclaration(n) &&
        moduleId(localPath(file, n.source.value)) === "server/ai/turn-state")) return

    function check(path, object, field) {
        const owner = owners.get(field)
        if (!owner || owner === file || !isTurn(path, object, file, field)) return
        report(path.node, "Turn." + field + " 只能由 " + owner + " 修改")
    }

    traverse(ast, {
        "AssignmentExpression|UpdateExpression|UnaryExpression|ForInStatement|ForOfStatement"(path) {
            const node = path.node
            if (types.isUnaryExpression(node) && node.operator !== "delete") return
            for (const target of targets(node.left ?? node.argument)) check(path, target.object, keyOf(target))
        },
        CallExpression(path) {
            const { callee, arguments: [target, ...args] } = path.node
            if (!types.isMemberExpression(callee) || !types.isIdentifier(callee.object) || path.scope.hasBinding(callee.object.name, true)) return
            if (callee.object.name === "Object" && keyOf(callee) === "assign") {
                for (const arg of args) if (types.isObjectExpression(arg)) for (const item of arg.properties) {
                    if (types.isObjectProperty(item)) check(path, target, item.computed ? item.key.value : item.key.name ?? item.key.value)
                }
            }
            if (callee.object.name === "Reflect" && keyOf(callee) === "set" && types.isStringLiteral(args[0])) {
                check(path, target, args[0].value)
            }
        },
    })
}
