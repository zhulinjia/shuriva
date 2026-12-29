// Worker-only ECMA-402 adapter. This receives serialized primitives, never
// source, host object references or guest callbacks. Failures stay opaque.
export function internationalize(request: string) {
    try {
        if (request.length > 8192) return
        const [kind, locale, options, value, parts] = JSON.parse(request)
        if (typeof locale !== "string" || !locale || typeof parts !== "boolean" ||
            !options || typeof options !== "object" || Array.isArray(options) ||
            !Object.values(options).every(item => ["string", "boolean", "number"].includes(typeof item))) return
        const settings = Object.assign(Object.create(null), options)
        if (kind === "DateTimeFormat" && typeof settings.timeZone === "string" && Number.isFinite(value)) {
            const formatter = new Intl.DateTimeFormat(locale, settings)
            return JSON.stringify(parts ? formatter.formatToParts(value) : formatter.format(value))
        }
        if (kind === "NumberFormat" && (typeof value === "string" || Number.isFinite(value))) {
            const formatter = new Intl.NumberFormat(locale, settings)
            return JSON.stringify(parts ? formatter.formatToParts(value) : formatter.format(value))
        }
    } catch {
        // No host errors, options or inputs are returned to the candidate.
    }
}
