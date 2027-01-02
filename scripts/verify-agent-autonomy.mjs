// Run against a freshly compiled dist-server. Only this harness can alter a first proposal.
import { mock } from "node:test"
import { Candidates } from "../dist-server/server/ai/candidates.js"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { join } from "node:path"
import Database from "better-sqlite3"
import { temporaryDirectory } from "./temporary-databases.mjs"
import { readConfiguration } from "../dist-server/server/ai/config-store.js"
import { readInstanceConfiguration } from "../dist-server/server/operations/read-instance.js"
import { selectConfig } from "../dist-server/server/ai/settings-policy.js"
import { createApplication } from "../dist-server/server/application.js"
import { createStorage } from "../dist-server/server/storage.js"
import { ModelPolicy } from "../dist-server/server/ai/model-policy.js"
import { modelLimits } from "../dist-server/server/config/model-limits.js"
import { ConfiguredWorkspaceModel } from "../dist-server/server/ai/provider.js"
import { WorkspaceAssistant } from "../dist-server/server/ai/service.js"
import { executeWorkspaceComponent } from "../dist-server/server/workspaces/runtime.js"
import { recordVisibleFields } from "../dist-server/shared/schemas/workspace-blocks/record-view.js"
import { assistantTurnSchema, taskBlocker } from "../dist-server/shared/schemas/assistant-turn.js"

// Pair the business objectives, not the wording. No live records or write capabilities.
const cases = [
    ["detail", "建一个工单明细工作台，表格列出工单号、区域、处理时长，按工单号倒序。", "我想从大到小按工单编号看记录。请做成工作台，表格里要有编号、区域和处理分钟数。"],
    ["filter", "给我做工单工作台，表格显示工单号和状态，支持按区域精确筛选。", "请直接生成一个可按所属区域等值过滤的工单列表工作台，列出状态和工单编号。"],
    ["aggregate", "新建工作台，用柱状图比较各区域的工单数，另用指标卡展示全部工单总数。", "做一个工单概况工作台，放一张全量工单计数卡，配一幅按区域统计单量的柱状图。"],
    ["groups", "创建工单分析工作台，表格按区域汇总总处理分钟数，由高到低排，再放一张显示不同区域数量的指标卡。", "请做工作台，用一张卡显示去重后的区域数，另列汇总表，每个区域一行，按累计处理时长从长到短排列。"],
    ["binding", "做一个按状态精确筛选的工单明细工作台，表中展示工单号和区域。", "生成工单工作台。明细表必须能等值过滤工单状态，展示区域与编号。"],
    ["query", "建立一张各区域工单数的柱状图和一份编号、状态明细表，放进工单工作台。", "做一个工作台，既有工单号与状态的明细表，也有每个区域的工单数量柱形图。"],
    ["combined", "请创建工作台，有全量工单数指标卡和工单明细表。表内显示编号、区域，编号从小到大排列。", "建一个工单工作台，表格按工单号升序展示编号和区域，另配所有工单总量卡片。"],
]

// Reserved for an independent repeat. Never choose a prompt based on a model response.
const repeat = [
    "给我生成一张工单工作台，做成编号降序的表格，我要看每笔工单的编号、所在区域和处理耗时（分钟）。",
    "工单工作台麻烦做成可按区域精确匹配的列表，需要看到工单编号和当前状态。",
    "请生成工单统计工作台。各区域分别收到多少单用柱状图对比，总单量放在单独的数字卡上。",
    "建个工作台查看每个区域累计处理工单的分钟数，区域汇总表按总耗时降序，去重后的区域个数用指标卡显示。",
    "我们要一页工单查看工作台。用状态作为等值筛选条件，表格展示工单号与所属区域。",
    "生成一个工单工作台供查看，柱状图展示分区域单量，旁边的明细表放每条工单的编号和状态。",
    "我需要工单总数卡片和一张明细表，请建到同个工作台里。表内显示工单号与区域，以工单编号正序呈现。",
]
const release = [
    "创建工单记录工作台，给我一份按编号从大到小排列的表格，每行包括工单号、区域以及处理分钟数。",
    "建一页工单查询工作台，可按区域做等值筛选，结果表需要有编号和工单状态两列。",
    "想比较每个区域的工单量，请生成工作台，用柱状图展示区域分布，另做一张所有工单的总数卡片。",
    "做一个区域分析工作台，表格展示各区域工单的合计处理时长，单位用分钟，耗时最长的区域排第一，依次递减。卡片显示共有多少个不同区域。",
    "建个工单列表工作台给我看编号和区域，按工单状态精确筛选列表。",
    "请创建工单概览工作台，把按区域计数的柱形图和展示编号、状态的工单列表放在一起。",
    "我想看所有工单，做成工作台。总量单独放在数字卡上，表格显示工单编号和对应区域，从最小的编号依次往下排。",
]
const protocolBase = [
    "给运营做一页工单工作台。明细表按编号倒排，每单显示编号、区域和处理用时（分钟）。",
    "新建工作台查工单，列表能按所属区域精确过滤，我需要在表里读到单号和状态。",
    "请做工单量看板工作台，卡片写出所有工单的数量，柱形图比较各区域的工单数量。",
    "准备一页工单工作台，区域数去重后单独做指标卡，表格按区域汇总处理分钟总数并按该总数倒序排。",
    "创建工单查询工作台，用状态做等值过滤，明细列表露出工单编号和区域。",
    "做个查看工单的工作台，明细用表格列编号与状态，分区域的单量统计用柱状图。",
    "帮忙生成工单工作台。所有工单总数做张指标卡，列表仅需包含工单编号、所属区域，编号由小排到大。",
]
const protocolNew = [
    "帮我搭个工单明细工作台，用表格展现每条的工单号、所在区域、处理分钟数，编号大的先显示，按编号降序。",
    "做个查单工作台。工单编号和状态列在表里，支持对所属区域进行等值筛选。",
    "建一页工单统计工作台，按区域用柱状图对比工单数，所有工单合起来的数量放到一张指标卡。",
    "请生成工单工作台，每个区域占汇总表一行，统计处理时间合计多少分钟，合计值降序排列；再放一张卡显示区域去重计数。",
    "我想用工作台按工单状态精确查找，帮我建一张这样的工单表，显示工单号、所在区域。",
    "为工单建个工作台，放一幅各区域工单数柱形图和一个列出工单号与状态的明细表。",
    "做一页工单查看工作台，明细用表列出区域和工单号，按单号从小到大排，同时用卡片给出全部工单数。",
]
const variants = { before: cases.map(([, a]) => a), after: cases.map(([, , b]) => b), repeat, release, protocolBase, protocolNew }
for (const prompts of Object.values(variants)) assert.equal(prompts.length, cases.length)
const paired = [
    ["detail", "给客服建工单流水页，按单号从大到小排，表里列编号、所属区域和处理耗时分钟数。",
        "生成工单工作台，明细表要有区域、工单号和处理分钟，把较大的单号排在前面。"],
    ["filter", "做一页工单检索工作台，用区域等值筛选，列表展示工单状态和工单编号。",
        "请给工单明细加一项区域精确查询，建成工作台让我能在表中看到状态和编号。"],
    ["aggregate", "做个工单概览，全部工单有多少放数字卡，区域之间的工单数比较用柱状图。",
        "创建运营工作台，用柱形图分区域展示单量，同时在卡片上看工单总量。"],
    ["groups", "我需要区域效率工作台，列出各区域合计耗时的分钟数，按合计降序，另做指标卡看不同区域个数。",
        "请创建一页工单汇总，去重区域数用卡片，每个区域总处理分钟在表里由高到低排。"],
    ["mean", "建工单耗时工作台，全部工单的平均处理分钟数和最长处理分钟数各占一张数值卡片。",
        "想同时看所有工单用时的最大值与均值。生成工作台，用两张独立指标卡展示，单位按分钟。"],
    ["dual", "做张工单核对表放在工作台，列出编号、区域和状态，区域与状态都可以等值过滤并能一起用。",
        "创建工单检索工作台，按区域和状态分别精确筛选，也能叠加。表内列工单号、当前状态和区域。"],
    ["continued", ["先讨论，不要生成。我想做工单明细查询，只看编号、区域和处理分钟，按编号从小到大，请给简短建议。", "现在按我刚才的列和顺序直接建成工作台，用一张表。"],
        ["暂时只给建议。我准备做一张工单表，显示处理分钟数、工单号、所属区域，工单编号升序。", "保留上面说的字段和排序，帮我生成这个工单明细工作台。"]],
    ["binding", "新建一个工单列表工作台让我选状态精确查询，一行一个工单，包含单号与所属区域。",
        "状态相同的工单我想筛出来看，做个带状态等值过滤的工作台，明细表里要有编号和区域。"],
    ["query", "请做查询页，工单号和状态放在明细表，旁边按区域画出工单数量柱形图。",
        "给我做工单工作台，区域单量用柱状图分析，每张工单的编号及状态用表格查看。"],
    ["combined", "帮我搭一个工单工作台，按编号正序列出工单号和所属区域，在上面加全量工单数卡片。",
        "请用工作台展示全部工单有几笔，放一张总量卡和一张工单号从小到大排列的编号与区域明细表。"],
]
const study = { ownershipBase: 1, ownershipNew: 2 }
// Hold the same checks and all previous failures fixed for an independent
// verification after the two metadata contracts could report errors together.
const verification = {
    detail: "搭一张工单业务表给我，从单号最大的一笔开始往下看。区域、处理分钟数和单号都要展示。",
    filter: "我想按所属区域精确筛工单，帮我创建一个能这样查询的工作台，筛选结果表显示单号、状态。",
    aggregate: "需要一页工单工作台，一张卡片告诉我总单数，并用一张柱状图把各区域的单数放在一起对比。",
    groups: "帮我生成区域工单工作台，用数字卡统计有几个不重复的区域，用明细表列出各区域合计处理分钟数并按合计从高到低排序。",
    mean: "把工单处理时间做成两张指标卡放到新工作台里。我关心全体工单的平均耗时和最高耗时，都按分钟看。",
    dual: "建一个查询工单的工作台，结果表列出工单编号、状态、所在区域。按状态和区域精确匹配的条件能各自使用，也能组合起来筛。",
    continued: ["先和我讨论一张工单明细表怎么呈现，先别搭建。列出单号、处理分钟数和区域，按单号由小到大。", "就采用刚讨论的字段和排序，给我创建一页只有一张明细表的工作台。"],
    binding: "建工单查询工作台，按工单状态精确匹配，在表格里逐单看到编号和归属区域。",
    query: "做一页工单业务分析，表里能逐行看工单编号和当前状态，另用柱形图按区域对比各自的工单数。",
    combined: "生成工单业务工作台，用一张卡显示所有工单的数量，另用列表展示每条工单的编号、区域，编号递增排序。",
}
assert.deepEqual(Object.keys(verification), paired.map(([key]) => key))
variants.ownershipFinal = Object.values(verification)
// Separate paired probes for the SQL fault. Report independently of the main series.
const probes = {
    queryProbeBase: ["创建一页工单分析工作台，柱状图比较各区域的工单量，表格列出每笔工单的编号、状态。"],
    queryProbeNew: ["请搭一个有图有表的工单工作台，用柱形图看不同区域各有多少工单，明细表要能看单号和状态。"],
}
const keysFor = variant => Object.hasOwn(probes, variant) ? ["query"] :
    variant === "ownershipFinal" || Object.hasOwn(study, variant) ? paired.map(([key]) => key) : cases.map(([key]) => key)
Object.assign(variants, probes)
for (const [variant, index] of Object.entries(study)) variants[variant] = paired.map(row => row[index])
const instructions = Object.values(variants).flat(2)
assert.equal(new Set(instructions).size, instructions.length)

const datasets = [
    [[11,"A","open",15],[12,"B","closed",20],[13,"A","closed",16],[14,"C","open",60],[15,"A","open",8]],
    [[27,"B","open",4],[7,"A","closed",31],[54,"C","open",24],[18,"D","closed",15],
        [39,"B","closed",35],[41,"B","closed",9],[20,"C","closed",25],[12,"B","closed",17]],
]

// Each source belongs to this temporary instance. Never modify a user's database or run generated SQL directly.
async function fixture(app, root, rows, index) {
    const path = join(root, "tickets-" + index + ".sqlite")
    const db = new Database(path)
    try {
        // An INTEGER PRIMARY KEY would silently sort both scans by ticket_no.
        db.exec("CREATE TABLE tickets(ticket_no INT NOT NULL PRIMARY KEY, region TEXT, status TEXT, minutes INTEGER)")
        assert.equal(index === 0, rows.every(([id], n) => !n || rows[n - 1][0] < id))
        const insert = db.prepare("INSERT INTO tickets VALUES (?,?,?,?)")
        for (const row of rows) insert.run(...row)
    } finally { db.close() }
    const { id } = await app.sources.create({ engine: "sqlite", name: "合成工单" + index, config: { path } })
    const fields = { ticket_no: "工单编号", region: "所属区域", status: "工单状态", minutes: "处理分钟数" }
    const columns = Object.keys(fields).map(name => ({ name, permissionOrigin: "user", allowAiValues: false }))
    await app.sources.updateMetadata(id, { revision: 0, relations: [], access: { version: 3, tables: [{ name: "tickets", columns }] },
        tables: [{ name: "tickets", description: "每个工单一条记录", columns: columns.map(({ name }) => ({ name, description: fields[name] })) }] })
    return id
}

function inject(step, name) {
    if (step.tool !== "propose_workspace") return false
    const doc = step.args.candidate
    const first = doc?.components?.[0]
    if (!first || typeof first !== "object" || !doc.queries?.[0] || typeof doc.queries[0] !== "object") return false
    if (name === "binding") first.queryId = "unbound_query"
    else if (name === "query") doc.queries[0].sql = "SELECT missing_output FROM tickets"
    else if (name === "combined" && doc.components[1] && typeof doc.components[1] === "object") {
        doc.components[1].id = first.id
        doc.queries[0].sql = "SELECT unknown_column FROM tickets"
    } else return false
    return true
}

function equalSet(list, expected) {
    return JSON.stringify([...list].sort()) === JSON.stringify([...expected].sort())
}
async function each(list, test) {
    for (const item of list) if (await test(item)) return true
    return false
}

// Compare actual rows, including their association with the displayed ID. A numeric value in a
// different column cannot stand in for the ID. Allow aliases and any valid component order.
async function evaluate(app, doc, key, data) {
    const visible = doc.components.filter(c => !c.layout?.hidden && !c.subview)
    const read = (c, controls) => executeWorkspaceComponent(app.sources, doc, c.id, controls ? { controls } : {})
    const groups = Map.groupBy(data, row => row[1])
    const cards = visible.filter(c => c.type === "count" || c.type === "metric")
    const values = await Promise.all(cards.map(async card => {
        const records = await read(card)
        return records.length === 1 ? Number(records[0][card.type === "count" ? "count" : card.field]) : NaN
    }))
    if (key === "mean") {
        const minutes = data.map(row => row[3])
        const mean = minutes.reduce((x,y) => x + y) / minutes.length
        return values.some((n,i) => Math.abs(n - mean) < 1e-7 && values.some((m,j) => j !== i && m === Math.max(...minutes)))
    }
    if (["aggregate", "combined", "groups"].includes(key) && !values.includes(key === "groups" ? groups.size : data.length)) return false
    if (key === "aggregate" || key === "query") {
        const bars = visible.filter(c => c.type === "chart" && c.chartType === "bar")
        if (!await each(bars, async c => equalSet((await read(c)).map(row => [row[c.xField], Number(row[c.yField])]),
            [...groups].map(([name, rows]) => [name, rows.length])))) return false
        if (key === "aggregate") return true
    }
    const tables = visible.filter(c => c.type === "table")
    if (key === "continued" && tables.length !== 1) return false
    return each(tables, async table => {
        const rows = await read(table)
        const fields = recordVisibleFields(table.recordView,
            Object.keys(rows[0] ?? {}).filter(f => !table.columns?.some(c => c.field === f && c.hidden)))
        if (key === "groups") {
            const sums = [...groups].map(([name, group]) => [name, group.reduce((n,r) => n + r[3], 0)]).sort((a,b) => b[1]-a[1])
            return rows.length === sums.length && [0,1].every(i => fields.some(f => rows.every((row,j) => row[f] === sums[j][i])))
        }
        const expected = [...data].sort((a,b) => (a[0]-b[0]) * (key === "detail" ? -1 : 1))
        const ordered = ["combined", "detail", "continued"].includes(key)
        const columns = key === "dual" ? [1,2] : key === "filter" || key === "query" ? [2] :
            key === "continued" || key === "detail" ? [1,3] : [1]
        return rows.length === data.length && each(fields, async id => {
            const sorted = ordered ? rows : [...rows].sort((a,b) => Number(a[id])-Number(b[id]))
            if (![0, ...columns].every(index => (index ? fields : [id]).some(f => sorted.every((r,i) => r[f] === expected[i][index])))) return false
            if (!["filter","binding","dual"].includes(key)) return true
            const controls = [...table.controls ?? [], ...table.pageFilters ?? []].filter(c => c.operator === "eq")
            const match = async (args, subset) => equalSet((await read(table, args)).map(r => r[id]), subset.map(r => r[0]))
            const probe = async (c, index) => {
                for (const value of index === 1 ? ["A","B","Z"] : ["open","closed","none"]) {
                    if (!await match({ [c.id]: value }, data.filter(r => r[index] === value))) return false
                }
                return match({}, data)
            }
            if (key !== "dual") return each(controls, c => probe(c, key === "filter" ? 1 : 2))
            return each(controls, async a => await probe(a,1) && each(controls, async b => a.id !== b.id && await probe(b,2) &&
                match({ [a.id]: "B", [b.id]: "closed" }, data.filter(r => r[1] === "B" && r[2] === "closed"))))
        })
    })
}

async function checkDraft(app, sourceIds, doc, key) {
    if (!doc || doc.queries.some(q => q.datasourceId !== sourceIds[0])) return []
    const outcomes = []
    for (const [i, data] of datasets.entries()) {
        const copy = structuredClone(doc)
        // Explicitly bind to the second, independently authorized synthetic source of identical shape.
        for (const query of copy.queries) query.datasourceId = sourceIds[i]
        try { outcomes.push(await evaluate(app, copy, key, data)) }
        catch { outcomes.push("execution_error") }
    }
    return outcomes
}

async function run() {
    const [variant, consent] = process.argv.slice(2)
    assert.ok(Object.hasOwn(variants, variant) && consent === "--confirm-paid")
    await using resources = new AsyncDisposableStack()
    const root = temporaryDirectory(resources)
    const storage = createStorage(join(root, "instance"))
    resources.defer(() => storage.close())
    const app = createApplication(storage)
    resources.defer(() => app.close())
    const sourceIds = []
    for (const [i, data] of datasets.entries()) sourceIds.push(await fixture(app, root, data, i))
    const [id] = sourceIds
    const load = () => readInstanceConfiguration(".shuriva", readConfiguration)
    const state = load()
    const matches = Object.keys(state.profiles).filter(k => state.profiles[k].provider === "deepseek")
    const serviceId = matches.length === 1 ? matches[0] : state.activeServiceId
    assert.ok(matches.includes(serviceId))
    const aiModel = { provider: "deepseek", modelId: "deepseek-flash", serviceId, serviceRevision: state.profiles[serviceId].revision }
    const config = selectConfig(state, aiModel)
    const origin = "https://api.deepseek.com"
    assert.equal(new URL(config.baseUrl).origin, origin)
    const limits = modelLimits(process.env)
    assert.ok(!limits.allowedOrigins || limits.allowedOrigins.includes(origin))
    const policy = new ModelPolicy(storage.db, { ...limits, allowedOrigins: [origin], dailyRequests: Math.min(limits.dailyRequests ?? 80, 80) })
    const assertCurrent = () => assert.deepEqual(selectConfig(load(), aiModel), config)
    const model = new ConfiguredWorkspaceModel(config, undefined, undefined, policy)
    let complete = 0, passed = 0, exposed = 0, confirmedByChecks = 0, recovered = 0
    const keys = keysFor(variant)
    for (const [index, key] of keys.entries()) {
        const result = { variant, key, injected: false, tools: [], errors: [], rejected: [], shown: [], attempts: [], draft: false, business: false }
        const tokens = []
        const prepared = []
        const session = randomUUID(), conversationId = randomUUID()
        let dialogueRef, dispatch = 0, firstAttempt
        // Observe the prepared draft only inside this isolated synthetic benchmark.
        // Never change preparation, approval or delivery, or put a document in the log.
        const original = Candidates.prototype.prepare
        const observer = mock.method(Candidates.prototype, "prepare", async function(signal) {
            const errors = await original.call(this, signal)
            if (!errors.length) prepared.push({ dispatch, doc: structuredClone(this.accepted.document) })
            return errors
        })
        const service = new WorkspaceAssistant(app.sources, () => ({
            modelId: model.modelId,
            async request(context, options) {
                const step = await model.request(context, { ...options,
                    onDispatch(...args) {
                        options.onDispatch?.(...args)
                        dispatch++
                        for (const issue of context.validation ?? []) result.shown.push([dispatch, issue.tool, issue.code, issue.path])
                    },
                    onRejectedSubmission(raw) {
                        options.onRejectedSubmission?.(raw)
                        const name = ["propose_workspace", "propose_sql"].includes(raw?.tool) ? raw.tool : "other"
                        if (name !== "other") firstAttempt ??= dispatch
                        result.rejected.push([dispatch, name])
                    },
                })
                if (["propose_workspace", "propose_sql"].includes(step.tool)) firstAttempt ??= dispatch
                if (!result.injected && inject(step, key)) {
                    result.injected = true
                    result.injectAt = dispatch
                }
                return step
            },
        }), { memory: app.memory, catalog: app.catalog, assertVersions: assertCurrent })
        const runTurn = instruction => service.turn(assistantTurnSchema.parse({
            instruction, surface: "create", aiModel, datasourceIds: [id], requestId: randomUUID(), conversationId, dialogueRef,
        }), {
            session, assertCurrent, onDialogue(ref) { dialogueRef = ref },
            record(e) {
                if (e.kind === "model" && e.bytes > 0) tokens.push(e)
                if (e.kind === "decision" && e.issue) (result.issues ??= []).push([dispatch, e.issue, e.callIndex])
            },
            onFeedback(f) {
                result.progress = f.taskProgress?.items.map(t => t.status)
                result.interrupted = !!f.taskProgress?.interrupted
                result.partialScope = !!f.partial
            },
            onToolEvent(e) {
                result.tools.push(e.tool + "/" + e.code)
                if (e.tool === "propose_workspace" || e.tool === "propose_sql") {
                    result.attempts.push(e.code)
                    if (e.code === "invalid_draft" && result.injectAt === dispatch) result.injectionRejected = true
                }
            },
            onDraftRejected(issues) { result.errors.push(...issues.map(i => i.code)) },
        })
        try {
            const task = variants[variant][index]
            if (Array.isArray(task)) {
                const discussion = await runTurn(task[0])
                result.publicDiscussion = !taskBlocker(discussion) && discussion.some(b =>
                    b.kind === "text" && !b.privateContext && !!b.text.trim())
                result.discussed = !!dialogueRef && result.publicDiscussion &&
                    !discussion.some(b => b.kind === "draft" || b.kind === "sql")
            }
            const blocks = await runTurn(Array.isArray(task) ? task[1] : task)
            const doc = blocks.find(b => b.kind === "draft")?.document
            result.draft = !!doc
            result.components = doc?.components.map(c => c.type)
            result.checks = await checkDraft(app, sourceIds, doc, key)
            const passes = checks => checks.length === datasets.length && checks.every(v => v === true) && result.discussed !== false
            result.business = passes(result.checks)
            // Only the independently executed output checks can verify these scenarios.
            result.confirmedByChecks = result.business && !result.interrupted && !result.partialScope
            result.firstAccepted = firstAttempt !== undefined && prepared[0]?.dispatch === firstAttempt && result.attempts[0] === "ok"
            result.firstBusiness = result.firstAccepted && passes(await checkDraft(app, sourceIds, prepared[0].doc, key))
            result.single = result.business && result.firstBusiness && result.attempts.length === 1
        } catch (e) { result.failure = e.reason ?? "verification_failed" }
        finally { observer.mock.restore() }
        const injected = ["query","binding","combined"].includes(key)
        if (injected) {
            const feedback = result.shown.filter(([n,tool]) => n > result.injectAt && tool === "propose_workspace")
            const hit = feedback.some(([n,,code,path]) => n === result.injectAt + 1 && (key === "binding"
                ? path.join(".") === "candidate.components.0.queryId"
                : code === "sql_invalid" && path.join(".") === "candidate.queries.0.sql"))
            result.exposed = !!result.injectionRejected && hit
            result.duplicateExposed = key === "combined" ? feedback.some(([,,code,path]) =>
                code === "custom" && path.join(".") === "candidate.components.1.id") : undefined
            result.recovered = result.exposed && result.business && result.attempts.at(-1) === "ok"
            if (key === "combined") result.bothFaultsRecovered = result.recovered && !!result.duplicateExposed
            if (result.exposed) exposed++
        }
        const sum = k => tokens.length && tokens.every(t => Number.isSafeInteger(t[k])) ? tokens.reduce((n, t) => n + t[k], 0) : null
        const usage = { input: sum("inputTokens"), output: sum("outputTokens"), cache: sum("cacheReadTokens") }
        console.log(JSON.stringify({ ...result, requests: tokens.length, ...usage, actions: tokens.map(t => t.tool ?? t.action),
            spans: tokens.map(({ bytes, correction, toolBytes, contextBytes, systemBytes, recoveryBytes, evidenceBytes, repairView,
                wire, inputTokens, outputTokens, cacheReadTokens, elapsedMs }) =>
                ({ bytes, correction, toolBytes, contextBytes, systemBytes, recoveryBytes, evidenceBytes, repairView,
                    wire, inputTokens, outputTokens, cacheReadTokens, elapsedMs })) }))
        if (usage.input === null || usage.output === null || tokens.length !== dispatch) break
        if (result.business) passed++
        if (result.confirmedByChecks) confirmedByChecks++
        if (result.recovered) recovered++
        complete++
    }
    console.log(JSON.stringify({ coverage: { planned: keys.length, complete, passed, confirmedByChecks, exposed, recovered } }))
    if (complete !== keys.length) throw Error("Incomplete model coverage")
    if (passed !== complete) process.exitCode = 1
}

run().catch(e => {
    console.error(JSON.stringify({ failure: e.reason ?? "setup", line: e.stack?.match(/verify-agent-autonomy.mjs:\d+/)?.[0] }))
    process.exitCode = 1
})
