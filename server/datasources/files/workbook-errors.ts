import { posix } from "node:path"
import { Parser } from "saxen"
import { strFromU8, unzipSync } from "fflate"
import { ServiceError } from "../../errors.js"

type CellIssue = { coordinate: string; detail: string }

function localName(tag: string) {
    return tag.slice(tag.lastIndexOf(":") + 1)
}

/** A missing formula cache and a real blank both decode as null. Inspect cell markup before handing the sheet to the value reader. */
function firstCellIssue(data: Uint8Array): CellIssue | undefined {
    const parser = new Parser()
    let issue: CellIssue | undefined
    let cell: { coordinate: string; error: boolean; formula: boolean; cached: string } | undefined
    let readingValue = false
    parser.on("openTag", (tag, attributes) => {
        if (issue) return
        const name = localName(tag)
        if (name === "c") {
            const { r, t } = attributes()
            cell = { coordinate: r ?? "位置未知", error: t === "e", formula: false, cached: "" }
        } else if (cell && name === "f") cell.formula = true
        else if (cell && name === "v") readingValue = true
    })
    parser.on("text", (text, decode) => {
        if (readingValue && cell && cell.cached.length < 32) cell.cached += decode(text.slice(0, 32))
    })
    parser.on("closeTag", (tag) => {
        const name = localName(tag)
        if (name === "v") readingValue = false
        if (name !== "c" || !cell) return
        if (cell.error) {
            const code = /^#[A-Z0-9/?!._]+$/i.test(cell.cached) ? cell.cached : "未知错误"
            issue = { coordinate: cell.coordinate, detail: `含有 Excel 错误值 ${code}` }
        } else if (cell.formula && !cell.cached.length) {
            issue = { coordinate: cell.coordinate, detail: "的公式没有缓存结果" }
        }
        cell = undefined
    })
    parser.parse(strFromU8(data))
    return issue
}

export function workbookErrors(bytes: Uint8Array) {
    let size = 0
    let entries = 0
    const xml = unzipSync(bytes, {
        filter(entry) {
            size += entry.originalSize
            if (++entries > 2048 || size > 32 * 1024 * 1024)
                throw new ServiceError("invalid_input", "Excel 解压后的大小或文件条目数超过限制。")
            return /\.(xml|rels)$/i.test(entry.name)
        },
    })
    function tags(path: string, each: (name: string, attrs: () => Record<string, string>, decode: (value: string) => string) => void) {
        const data = xml[path]
        if (!data) return
        const parser = new Parser()
        parser.on("openTag", (tag, attrs, decode) => each(localName(tag), attrs, decode))
        parser.parse(strFromU8(data))
    }
    function target(base: string, value: string) {
        return posix.normalize(value.startsWith("/") ? value.slice(1) : posix.join(base, value))
    }
    let workbook = "xl/workbook.xml"
    tags("_rels/.rels", (name, attrs, decode) => {
        if (name === "Relationship" && attrs().Type?.endsWith("/officeDocument")) workbook = target("", decode(attrs().Target!))
    })
    const folder = posix.dirname(workbook)
    const paths = new Map<string, string>()
    tags(posix.join(folder, "_rels", posix.basename(workbook) + ".rels"), (name, attrs, decode) => {
        if (name !== "Relationship") return
        const { Id, Target, Type } = attrs()
        if (Id && Target && Type?.endsWith("/worksheet")) paths.set(Id, target(folder, decode(Target)))
    })
    const errors = new Map<string, CellIssue>()
    tags(workbook, (name, attrs, decode) => {
        if (name !== "sheet") return
        const sheet = attrs()
        const id = Object.keys(sheet).find((key) => key.endsWith(":id"))
        const path = id && paths.get(sheet[id]!)
        if (!path || !sheet.name) return
        const data = xml[path]
        const issue = data && firstCellIssue(data)
        if (issue) errors.set(decode(sheet.name), issue)
    })
    return errors
}
