import type { JSONSchema7 } from "ai"

// The same periods, filters, display options and column lists occur on several
// component types. Factor only identical, sizeable schemas in the private copy
// of a tool declaration. Each tool remains a self-contained draft-07 document.
export function compactParameters(root: JSONSchema7) {
    if (root.definitions || root.$defs) return
    const groups = new Map<string, { name: string; nodes: JSONSchema7[] }>()
    function collect(node: JSONSchema7 | boolean, name: string) {
        if (typeof node === "boolean") return
        const key = JSON.stringify(node)
        // Even a short identifier or enum can pay for a definition if repeated
        // across many branches. Skip only nodes smaller than a local reference.
        if (key.length >= 30) {
            const existing = groups.get(key)
            if (existing) {
                existing.nodes.push(node)
                // Once a parent is shared its children only appear once.
                return
            }
            groups.set(key, { name, nodes: [node] })
        }
        for (const [field, schema] of Object.entries(node.properties ?? {})) collect(schema, field)
        if (node.items && !Array.isArray(node.items)) collect(node.items, name + "Item")
        for (const options of [node.oneOf, node.anyOf, node.allOf]) {
            for (const option of options ?? []) collect(option, name)
        }
    }
    collect(root, "input")
    let index = 0
    for (const [key, { name, nodes }] of groups) {
        if (nodes.length < 2) continue
        const id = name.replace(/[^A-Za-z0-9_]/gu, "").slice(0, 10) + (index + 1)
        const ref = "#/definitions/" + id
        const overhead = (root.definitions ? 0 : '"definitions":{},'.length) + id.length + 4
        if (Buffer.byteLength(key) * (nodes.length - 1) <= overhead + JSON.stringify({ $ref: ref }).length * nodes.length) continue
        index++
        root.definitions ??= {}
        root.definitions[id] = { ...nodes[0] }
        for (const node of nodes) {
            for (const key of Object.keys(node)) Reflect.deleteProperty(node, key)
            node.$ref = ref
        }
    }
}
