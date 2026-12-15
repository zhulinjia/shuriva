export function chartDates(...texts: (string | undefined)[]) {
    const dates = new Set<string>()
    for (const text of texts) {
        if (!text) continue
        for (const match of text.matchAll(/(?<!\d)(\d{4})[-/年](\d{1,2})[-/月](\d{1,2})(?!\d)/gu)) {
            dates.add([match[1], match[2]!.padStart(2, "0"), match[3]!.padStart(2, "0")].join("-"))
        }
    }
    return dates
}
