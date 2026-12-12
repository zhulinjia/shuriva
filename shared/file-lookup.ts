/** Extra per-row match flag used to distinguish an absent lookup from a matched null value. */
export function getLookupMatchField(fields: readonly string[]): string {
    const names = new Set(fields.map((field) => field.toLowerCase()))
    let name = "__shuriva_lookup_matched"
    while (names.has(name)) name += "_"
    return name
}
