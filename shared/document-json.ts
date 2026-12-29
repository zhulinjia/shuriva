export function stableDocumentJson(input: unknown) {
    return JSON.stringify(input, (_, value: unknown) => {
        if (!value || typeof value !== "object" || Array.isArray(value)) return value
        return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a === b ? 0 : 1))
    })
}
