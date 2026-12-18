export function saveDownload(file: Blob, name: string) {
    const url = URL.createObjectURL(file)
    try {
        const link = document.createElement("a")
        link.href = url
        link.download = name.replace(/[<>:"/\\|?*\p{Cc}]/gu, "_")
        link.click()
    } finally {
        window.setTimeout(() => URL.revokeObjectURL(url), 1000)
    }
}
