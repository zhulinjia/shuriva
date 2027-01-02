import type { TurnResults } from "./turn-results.js"
import type { z } from "zod"
import type { Candidates } from "./candidates.js"
import type { GenerationScope } from "./generation-sources.js"
import { organizeContextSchema, presentedDatasetSchema } from "./schemas/working-memory.js"
import { parseToolInput, rejectedInput } from "./validation-feedback.js"

export const dialogueBytes = 10_240
type Note = NonNullable<z.output<typeof organizeContextSchema>["notes"]>[number]
type PublicMessage = { user?: string; assistant?: string; cursor?: number }
type Reference = { turn: number; role: "user" | "assistant"; start: number; length: number; kind: Note["kind"] }
type Dataset = { sourceId: string; tableName: string; fields: string[] }
type Scope = { scope: string; rules?: string; target?: string }
export type MemorySnapshot = Scope & { notes: Reference[]; datasets: Dataset[] }

function size(value: unknown) { return Buffer.byteLength(JSON.stringify(value)) }

// A pointer addresses the append-only sealed transcript, never the rotating
// model window or its cursors. New redactions invalidate the entire source.
function excerpt(messages: PublicMessage[], { turn, role, kind, start, length }: Reference) {
    const message = messages[turn]
    const source = message?.[role]
    if (!source) return
    const end = start + length
    // An isolated fragment can reverse the meaning of a user constraint.
    // Include the immediate wording and a cursor into this turn's public history.
    return {
        role, kind, text: source.slice(start, end), cursor: message.cursor,
        ...(role === "user" && start && { before: source.slice(Math.max(0, start - 40), start) }),
        ...(role === "user" && end < source.length && { after: source.slice(end, end + 40) }),
    }
}

function locate(messages: PublicMessage[], { kind, text }: Note): Reference | undefined {
    for (let turn = messages.length - 1; turn >= 0; turn--) {
        for (const role of ["user", "assistant"] as const) {
            if (role === "assistant" && (kind === "goal" || kind === "decision")) continue
            const start = messages[turn]?.[role]?.indexOf(text) ?? -1
            if (start >= 0) return { turn, role, start, length: text.length, kind }
        }
    }
}

// Keep recently presented field names only. The sealed index and the wire
// projection have separate byte limits, independent of the number of tables.
function indexDatasets(pages: Iterable<Dataset>) {
    const tables = new Map<string, { sourceId: string; tableName: string; fields: Set<string> }>()
    for (const { sourceId, tableName, fields } of pages) {
        const key = JSON.stringify([sourceId, tableName])
        const table = tables.get(key) ?? { sourceId, tableName, fields: new Set<string>() }
        tables.delete(key)
        for (const field of fields) {
            table.fields.delete(field)
            table.fields.add(field)
        }
        tables.set(key, table)
    }
    let room = dialogueBytes * 2
    const kept: Dataset[] = []
    for (const { sourceId, tableName, fields } of [...tables.values()].reverse()) {
        const entry: Dataset = { sourceId, tableName, fields: [] }
        room -= size(entry) + 1
        for (const field of [...fields].reverse()) {
            room -= size(field) + 1
            if (room < 0) break
            entry.fields.push(field)
        }
        if (entry.fields.length) kept.push({ ...entry, fields: entry.fields.reverse() })
        if (room < 0) break
    }
    return kept.reverse()
}

function projectDatasets(scope: GenerationScope, datasets: Dataset[]) {
    let room = dialogueBytes * 2
    return datasets.slice().reverse().flatMap(({ sourceId, tableName, fields }) => {
        const dataset = scope.getDataset(sourceId, tableName)
        if (!dataset) return []
        const table = { sourceId, tableName, engine: dataset.engine }
        const available = new Map(dataset.columns.map(column => [column.name, column]))
        room -= size({ ...table, columns: [] }) + 1
        const columns = []
        for (const field of fields.slice().reverse()) {
            const column = available.get(field)
            if (!column) continue
            const item = { name: column.name, type: column.type, description: column.description?.slice(0, 80) }
            room -= size(item) + 1
            if (room < 0) break
            columns.push(item)
        }
        return columns.length ? [{ ...table, columns: columns.reverse() }] : []
    })
}

export class WorkingMemory {
    readonly #key: Scope
    readonly #messages: PublicMessage[]
    readonly #prior: Reference[]
    readonly #datasets: Dataset[]
    readonly #known: ReturnType<typeof projectDatasets>
    readonly #pages = new Map<string, Dataset>()
    #presented = false
    readonly #organized = new Set<string>()
    #notes: Reference[]

    constructor(scope: GenerationScope, key: Scope, messages: PublicMessage[], saved?: MemorySnapshot) {
        this.#key = key
        this.#messages = messages
        const prior = saved?.scope === key.scope && saved.rules === key.rules && saved.target === key.target ? saved : undefined
        this.#notes = this.#prior = prior?.notes.filter(ref => excerpt(messages, ref)) ?? []
        for (const note of this.#notes) this.#organized.add(JSON.stringify(note))
        this.#datasets = prior?.datasets ?? []
        this.#known = projectDatasets(scope, this.#datasets)
    }

    context() {
        return {
            ...(this.#notes.length && { workingMemory: this.#notes.map(ref => excerpt(this.#messages, ref)!) }),
            ...(this.#known.length && { knownDatasets: this.#known }),
        }
    }

    organize(input: unknown, results?: TurnResults) {
        const parsed = parseToolInput(organizeContextSchema, input)
        if (!parsed.success) throw rejectedInput(parsed.validation.map(issue => ({ ...issue, tool: "organize_context" })))
        const { notes = [], focus } = parsed.data
        const select = results?.selection(focus)
        if (size(notes) > dialogueBytes / 2) throw rejectedInput([{ tool: "organize_context", code: "too_big",
            path: ["notes"], reason: "请摘取更短的业务要点，或直接继续当前任务。" }])
        const refs = notes.map((note, i) => {
            const ref = locate(this.#messages, note)
            if (!ref) throw rejectedInput([{ tool: "organize_context", code: "invalid_reference", path: ["notes", i, "text"],
                reason: "请摘录可见对话的连续原文，目标和决定只取用户原话。也可跳过整理继续处理。" }])
            return ref
        })
        if (size(refs.map(ref => excerpt(this.#messages, ref))) > dialogueBytes / 2) throw rejectedInput([{
            tool: "organize_context", code: "too_big", path: ["notes"], reason: "要点和原文过长，请只保留影响决策的部分或直接继续。" }])
        // Reordering or alternating notes is not new evidence. An edit never
        // resets the existing no-progress counter or a failed proposal.
        const references = [...refs.map(ref => JSON.stringify(ref)), ...focus ?? []]
        const changed = references.some(ref => !this.#organized.has(ref))
        for (const ref of references) this.#organized.add(ref)
        select?.()
        if (parsed.data.notes) this.#notes = refs
        return changed
    }

    // Called only for the exact projection that reached the model. A tightened
    // request may have dropped every field. Never reissue write/inspection grants.
    present(view: object, candidates: Candidates) {
        if (!this.#presented && "knownDatasets" in view && view.knownDatasets === this.#known) {
            this.#presented = true
            for (const table of this.#known) {
                candidates.evidence.recordReadFields(table.sourceId, table.tableName, table.columns.map(c => c.name))
            }
        }
        if (!("results" in view) || !Array.isArray(view.results)) return
        for (const item of view.results) {
            if (item.tool !== "describe_dataset" || this.#pages.has(item.ref)) continue
            const page = presentedDatasetSchema.safeParse(item.data).data
            if (page?.columns.length) this.#pages.set(item.ref, {
                sourceId: page.sourceId, tableName: page.name, fields: page.columns.map(c => c.name),
            })
        }
    }

    presentedFields(sourceId?: unknown) {
        return this.#presented && this.#known.some(table => !sourceId || table.sourceId === sourceId)
    }

    snapshot(retained: PublicMessage[], privateTurn: boolean, project?: (text?: string) => string | undefined): MemorySnapshot | undefined {
        const notes = (privateTurn ? this.#prior : this.#notes).filter(({ turn, role }) =>
            retained[turn]?.[role] === this.#messages[turn]?.[role] && (!project || project(retained[turn]?.[role])))
        const datasets = privateTurn || !this.#pages.size ? this.#datasets : indexDatasets([...this.#datasets, ...this.#pages.values()])
        if (notes.length || datasets.length) return { ...this.#key, notes, datasets }
    }
}
