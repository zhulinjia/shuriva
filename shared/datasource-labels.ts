/** Keep display labels distinct without changing the configured name or the binding ID. */
export function labelSources<T extends { id: string; name: string }>(sources: readonly T[]): T[] {
    const groups = new Map<string, Set<string>>()
    for (const { id, name } of sources) {
        const ids = groups.get(name) ?? new Set<string>()
        ids.add(id)
        groups.set(name, ids)
    }
    return sources.map((source) => {
        const group = groups.get(source.name)!
        if (group.size < 2) return source
        const prefix = source.id.slice(0, 8)
        const code = [...group].some((id) => id !== source.id && id.startsWith(prefix)) ? source.id : prefix
        return { ...source, name: `${source.name} [${code}]` }
    })
}
