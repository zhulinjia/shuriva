export function validFileIdentifier(name: string): boolean {
    return name.trim().length > 0 && name.length <= 120 && !Array.from(name).some((c) => c.charCodeAt(0) < 32)
}
