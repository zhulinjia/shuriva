// Compare canonical origins exactly as browsers send them. No paths, credentials or wildcards.
export function isHttpsOrigin(value: string | undefined): value is string {
    if (!value) return false
    const url = URL.parse(value)
    return !!url && url.protocol === "https:" && url.origin === value && !/[*,]/.test(url.hostname)
}
