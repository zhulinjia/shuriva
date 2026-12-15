// Cell text can use nearly the full query response budget. Bound what the browser lays out at once.
export const autoFoldAt = 512
export const chunkSize = 2048

export function textPreview(text: string) {
    return text.length <= 80 ? text : Array.from(text.slice(0, 130)).slice(0, 64).join("") + "…"
}

export function textChunk(text: string, index: number) {
    function boundary(offset: number) {
        const code = text.charCodeAt(offset)
        return code >= 0xdc00 && code <= 0xdfff ? offset - 1 : offset
    }
    return text.slice(boundary(index * chunkSize), boundary((index + 1) * chunkSize))
}
