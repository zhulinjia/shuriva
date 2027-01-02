// Validate with the native parser but keep the supplied tokens. Re-serializing its
// result would change large integers, repeated keys, escapes and key order.
export function formatViewerJson(source: string) {
    try { JSON.parse(source) } catch { return undefined }

    const spans: { start: number; end: number; color: string }[] = []
    let text = ""
    let depth = 0
    // Bound whitespace expansion for deeply nested payloads.
    const newline = () => "\n" + "  ".repeat(Math.min(depth, 16))
    for (const [token] of source.matchAll(/"(?:[^"\\]|\\.)*"|\[\s*\]|\{\s*\}|[{}[\],:]|[^\s"{}[\],:]+/gu)) {
        if (token === "{" || token === "[") {
            depth++
            text += token + newline()
        } else if (token === "}" || token === "]") {
            depth--
            text += newline() + token
        } else if (token === ",") {
            text += "," + newline()
        } else if (token === ":") {
            spans[spans.length - 1]!.color = "text-primary font-semibold"
            text += ": "
        } else if (token[0] === "{" || token[0] === "[") {
            text += token[0] === "{" ? "{}" : "[]"
        } else {
            const color = token[0] === '"' ? "text-success" : /^[tfn]/.test(token) ? "text-chart-4" : "text-chart-2"
            spans.push({ start: text.length, end: text.length + token.length, color })
            text += token
        }
    }
    return { text, spans }
}
