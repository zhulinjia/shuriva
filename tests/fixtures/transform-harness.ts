import { runSandbox } from "@/app/community/workspaces/runtime/transforms/sandbox"
import { partitions, type SandboxJob, type SandboxReply } from "@/app/community/workspaces/runtime/transforms/protocol"

type Code = Extract<SandboxReply, { ok: false }>["code"]
type Values = Extract<SandboxReply, { ok: true }>["values"]
type Mode = SandboxJob["scope"] | "raw"
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
const defaultJob: SandboxJob = {
    source: "function transform(input) { return input }",
    scope: "value", inputs: [{ label: "test" }], output: "text", checkOnly: false,
}

function assert(condition: unknown, label: string): asserts condition {
    if (!condition) throw new Error(label)
}

function matches(result: SandboxReply, values: Values, label: string) {
    assert(result.ok, result.ok ? label : label + ": " + result.code)
    assert(JSON.stringify(result.values) === JSON.stringify(values), label + ": unexpected values")
}

function rejected(result: SandboxReply, codes: readonly Code[], label: string) {
    assert(!result.ok && codes.includes(result.code), label + (result.ok ? ": accepted" : ": " + result.code))
    assert(Object.keys(result).sort().join(",") === "code,ok", label + ": unexpected error data")
}

// Account for UTF-8 payload bytes independently of the browser's internal structured clone storage.
async function transfers(job: SandboxJob) {
    const encoder = new TextEncoder()
    const bytes = (value: unknown) => encoder.encode(JSON.stringify(value)).length
    const requests: number[] = []
    const replies: number[] = []
    const dispatch = Worker.prototype.postMessage
    Worker.prototype.postMessage = function (this: Worker, message: unknown, options?: Transferable[] | StructuredSerializeOptions) {
        if (message && typeof message === "object" && "job" in message) {
            requests.push(bytes(message))
            this.addEventListener("message", ({ data }) => replies.push(bytes(data)), { capture: true, once: true })
        }
        Reflect.apply(dispatch, this, [message, options])
    }
    try {
        const result = await runSandbox(job)
        await delay(0)
        return { requests, replies, result }
    } finally {
        Worker.prototype.postMessage = dispatch
    }
}

async function partitionChecks() {
    const inputs = Array.from({ length: 80 }, (_, i): SandboxJob["inputs"][number] => i < 40 ? { label: 1 } : { label: 0, extra: 0 })
    const uneven = await transfers({ ...defaultJob, scope: "row", source: "function transform() { return 'ok' }", inputs })
    rejected(uneven.result, ["contract_invalid"], "inconsistent fields across partitions")
    assert(uneven.requests.length === 0, "mixed input shape crossed the Worker boundary")
    const over = await transfers({
        ...defaultJob, source: "function transform(v) { return v ? 'a'.repeat(3400) : '' }",
        inputs: inputs.map(({ label }) => ({ label })),
    })
    matches(over.result, inputs.map(({ label }) => label ? "a".repeat(3400) : ""), "uneven legal output")
    assert(over.requests.length === partitions(80) && over.replies.length > 0, "expected split Worker execution")
    assert(over.replies.every((size) => size <= 256 * 1024), "oversize partition crossed the Worker boundary")
}

async function memoryProbe() {
    const sample = await transfers({
        ...defaultJob, source: "function transform(v) { return v.slice(0, 1200) }",
        inputs: Array.from({ length: 200 }, () => ({ label: "a".repeat(2500) })),
    })
    matches(sample.result, Array(200).fill("a".repeat(1200)), "large legal projection")
    assert(sample.requests.length === partitions(200) && sample.replies.length === partitions(200),
        "expected one transfer per partition in each direction")
    return { requests: sample.requests, replies: sample.replies }
}

async function check() {
    const run = (source: string, patch: Partial<SandboxJob> = {}) => runSandbox({ ...defaultJob, ...patch, source })
    const syntaxOnly = { checkOnly: true, inputs: [] }
    matches(await run('throw Error("top level"); function transform(input) { throw Error("body") }', syntaxOnly), [], "compile only")
    rejected(await run("function transform( {", syntaxOnly), ["syntax_invalid"], "invalid syntax")
    rejected(await run('throw Error("top level"); function transform(input) { return input }'), ["runtime_error"], "top level")
    rejected(await run("async function transform() { return 'text' }"), ["contract_invalid"], "async entry")
    rejected(await run("function transform(v) { (async () => { await v })(); return v }"), ["contract_invalid"], "pending callback")
    matches(await run("function transform(v) { return /^test$/.test(v) ? 'ok' : 'wrong' }"), ["ok"], "regular expression")
    matches(await run("function transform() { return typeof (() => {}).constructor }"), ["undefined"], "no dynamic constructor")
    rejected(await run("function transform() { return 0 }"), ["contract_invalid"], "wrong scalar type")
    matches(await run("const transform = v => v.toUpperCase()"), ["TEST"], "arrow entry")
    const number: Partial<SandboxJob> = { output: "number", inputs: [{ label: 3 }] }
    for (const source of [
        "function(input){\n  return input+1\n}",
        "// leading\nfunction /* description */ (x) { return x+1 }; // trailing",
        "function 加一(原值) { return 原值 + 1 }",
        "(function(x) {return x + 1});",
        "x => x + 1;",
        "const inc = (x) => x + 1; // end",
        "let inc = function plus(x) { return x + 1 }",
        "function inc(x){ const add = n => n + 1; return add(x) }",
        "function helper(x){return x+1} function transform(x){return helper(x)} transform",
        "function helper(x){return x+2} const adjust = n => helper(n) - 1; adjust",
        "const helper = x => x + 2; x => helper(x) - 1",
        "function transform(x){return x * 10} function helper(x){return x + 1} helper",
        "function transform(x){return x * 10}; x => x + 1",
        "let transform; transform = x => x + 1",
        "let add; add = x => x + 1",
        "globalThis.transform = x => x * 10; x => x + 1",
        "const note='function transform() {}'; function f(x){return x+1}",
    ]) {
        matches(await run(source, syntaxOnly), [], "entry compile")
        matches(await run(source, number), [4], "entry run")
    }
    for (const source of [
        "function mask(prefix,v){return prefix} const format=mask.bind(null,'***'); format",
        "function raw(v){return v} const transform = (() => v => '***')(); transform",
        "const key = 'transform'; globalThis[key] = v => v; () => '***'",
    ]) matches(await run(source), ["***"], "only invoke the explicitly selected function")
    for (const [source, code] of [
        ["function raw(v){ return v } const transform = 42; transform", "entry_missing"],
        ["function helper(v){ return v } function transform(v){return '***'}", "entry_ambiguous"],
        ["function raw(v){return v} const transform = (() => v => '***')()", "entry_ambiguous"],
        ["function raw(v){return v} globalThis['transform'] = v => '***'", "entry_ambiguous"],
        ["globalThis.transform = v => '***'", "entry_missing"],
        ["const a = 1", "entry_missing"],
        ["'function transform(x){}'", "entry_missing"],
        ["(x => x)(3)", "entry_missing"],
        ["function a(x){ return x } const b = x => x", "entry_ambiguous"],
        ["function raw(v){return v} let mask; mask = v => '***'", "entry_ambiguous"],
        ["async v => v", "entry_async"],
        ["function*(v) { yield v }", "entry_async"],
        ["function(v) { return v } trailing", "syntax_invalid"],
    ] as const) rejected(await run(source, syntaxOnly), [code], "invalid entry")
    for (const patch of [
        { scope: "workspace" }, { output: "link" }, { checkOnly: true }, { inputs: [] }, { inputs: [{}] },
        { scope: "row", inputs: [{ a: "x" }, { b: "y" }] }, { inputs: [{ label: "x", extra: "y" }] },
        { inputs: [{ "": "z" }] }, { extra: "unexpected" },
    ]) rejected(await runSandbox({ ...defaultJob, ...patch } as SandboxJob), ["contract_invalid"], "bad job shape")
    const changing = { ...defaultJob, inputs: [{ label: "before" }] }
    const snapshot = runSandbox(changing)
    changing.inputs[0]!.label = "after"
    changing.source = "function transform() { return 'after' }"
    matches(await snapshot, ["before"], "snapshot during load")
    const inputs = [{ name: "a", amount: 1 }, { name: "b", amount: 2 }]
    matches(await run("function transform(input) { return input.name + input.amount }", { scope: "row", inputs }), ["a1", "b2"], "row")
    matches(await run("({name,amount}) => name + amount", { scope: "row", inputs }), ["a1", "b2"], "row arrow")
    const fields = Object.fromEntries(Array.from({ length: 100 }, (_, i) => ["列 " + i, i]))
    matches(await run('row => row["列 99"] + Object.keys(row).length', {
        scope: "row", output: "number", inputs: [fields],
    }), [199], "full query width")
    const special = [{ index: "original", ["__proto__"]: "kept", constructor: "ctor", 'a"b': "quoted" }]
    matches(await run(`rows => rows.map((r, index) => ({ index, value:
        [r.index, r["__proto__"], r.constructor, r['a"b'], Object.hasOwn(r, "v1")].join("/")
    }))`, { scope: "page", inputs: special }), ["original/kept/ctor/quoted/false"], "literal keys and no alias")
    const page = { scope: "page", output: "number", inputs } as const
    matches(await run("function(rows){return rows.map(({amount}, index) => ({index,value:amount + 1}))}", page), [2, 3], "page anonymous")
    matches(await run("function transform(input) { return input.map((r, index) => ({ index, value: r.amount - input[0].amount })) }",
        page), [0, 1], "page")
    for (const body of [
        "[]", "[{index:0,value:1},{index:0,value:2}]", "[{index:1,value:1},{index:0,value:2}]",
        "input.map((r,index) => ({index,value:0,extra:1}))", "input.map((r,index) => ({index,value:'0'}))",
        "input.map((r,index) => ({index,get value(){return 0}}))",
    ]) rejected(await run("function transform(input) { return " + body + " }", page), ["contract_invalid"], "invalid page shape")
    matches(await run("function transform(input) { return input }", {
        inputs: [{ label: null }, { label: "9007199254740993.00" }],
    }), [null, "9007199254740993.00"], "nullable decimal text")
    const isolated = "function transform(input) { globalThis.seen = (globalThis.seen || 0) + 1; return globalThis.seen }"
    for (const scope of ["row", "value"] as const) {
        const options = { scope, inputs: [{ label: 0 }, { label: 0 }], output: "number" as const }
        matches(await run(isolated, options), [1, 1], "isolated rows and tasks")
        const prototype = "function transform() { Object.prototype.n = (Object.prototype.n || 0) + 1; return ({}).n }"
        matches(await run(prototype, options), [1, 1], "isolated prototypes")
    }
    const globals = [
        "fetch", "WebSocket", "XMLHttpRequest", "Worker", "postMessage", "importScripts", "window", "document", "navigator",
        "location", "localStorage", "sessionStorage", "indexedDB", "setTimeout", "setInterval", "process", "require",
        "WebAssembly", "SharedArrayBuffer", "Proxy", "Function", "eval",
    ]
    const checkGlobals = globals.map((name) => "typeof " + name + " === 'undefined'").join(" && ")
    matches(await run("function transform(input) { return (" + checkGlobals + ") ? 'ok' : 'host' }"), ["ok"], "guest globals")
    matches(await run("() => [typeof __intl, typeof Date.now, typeof Date.prototype.constructor.now].join('/')"),
        ["undefined/undefined/undefined"], "no native callback or clock")
    rejected(await run("() => new Date().toISOString()"), ["runtime_error"], "clock")
    matches(await run("v => new Intl.DateTimeFormat('en-GB',{ timeZone:'Asia/Shanghai',hour:'2-digit',minute:'2-digit' }).format(new Date(v))",
        { inputs: [{ label: "2026-12-28T18:04:20.282Z" }] }), ["02:04"], "cross-day")
    matches(await run("v => new Intl.DateTimeFormat('en-GB',{ timeZone:'America/New_York',hour:'2-digit',minute:'2-digit' }).formatToParts(Date.parse(v)).map(p=>p.value).join('')",
        { inputs: [{ label: "2026-03-08T06:59:00Z" }, { label: "2026-03-08T07:00:00Z" }] }), ["01:59","03:00"], "DST")
    matches(await run("() => new Intl.NumberFormat('de-DE',{useGrouping:false}).format('9007199254740993.12')"),
        ["9007199254740993,12"], "decimal text")
    matches(await run("() => [BigInt('9007199254740993')+1n, new Set(['a','a']).size, 'é'.normalize()].join('/')"),
        ["9007199254740994/1/é"], "exact integer and normalization")
    rejected(await run("() => Intl.DateTimeFormat('en').format(0)"), ["runtime_error"], "explicit zone")
    matches(await run('v => ({ text: "<i>" + v + "</i>", tone: "blue", icon: "up", presentation: "badge" })'),
        [{ text: "<i>test</i>", tone: "blue", icon: "up", presentation: "badge" }], "inert structured label")
    matches(await run('rows => rows.map((r, index) => ({index,value:{text:index ? null : r.name, presentation:"plain"}}))',
        { scope: "page", inputs }), [{ text: "a", presentation: "plain" }, { text: null, presentation: "plain" }], "structured page")
    matches(await run("() => { Object.prototype.toJSON = () => 'wrong'; return {text:'ok'} }"), [{ text: "ok" }], "inert copy")
    rejected(await run('() => ({text:"no"})', { output: "number" }), ["contract_invalid"], "numeric contract")
    for (const expression of [
        '({get text(){ throw Error() }})', '({text:"ok", get icon(){throw Error()}})', '({text:"ok",style:"red"})',
        '({text:"ok",tone:"custom"})', '({text:"ok",icon:"external"})', '({text:"ok",presentation:"html"})',
        '({text:"ok",toJSON(){return "wrong"}})', 'Object.create({text:"inherited"})', '({text:{}})', '({text:123})',
        '({text:"ok",[Symbol()]:1})', 'Object.defineProperty({ text: "ok" }, "hidden", {value: 1})',
    ]) rejected(await run("() => " + expression), ["contract_invalid"], "malformed structured label")
    rejected(await run("() => ({text:'\\n'.repeat(140000)})"), ["limit"], "escaped JSON output size")
    matches(await run("(v, lookup) => [lookup(v)?.label, lookup('other')?.label].join('/')", {
        lookup: { field: "label", entries: [{ value: "test", label: "mapped" }, { value: "other", label: "private" }] },
    }), ["mapped/"], "lookup never sees another invocation's dictionary entries")
    const replay = "function transform() { return [typeof Date==='function' ? Date.now() : 0,typeof Math.random==='function' ? Math.random() : 0].join('/') }"
    const first = await run(replay)
    if (first.ok) matches(await run(replay), first.values, "time and random replay")
    else rejected(first, ["runtime_error", "contract_invalid"], "blocked time and random")
    for (const body of [
        "return {}", "return []", "return 0", "return true", "return undefined", "return () => 1",
        "return {get value(){throw Error('private')}}", "const a = {}; a.a = a; return a",
        "return Promise.resolve('test')", "throw new Error('private diagnostic')",
    ]) rejected(await run("function transform(input) { " + body + " }"), ["contract_invalid", "runtime_error"], "invalid output")
    for (const value of ["NaN", "Infinity", "-Infinity"]) {
        rejected(await run("function transform() { return " + value + " }", { output: "number" }), ["contract_invalid"], "non-finite")
    }
    for (const patch of [
        { inputs: Array.from({ length: 201 }, () => ({ label: "a" })) }, { inputs: [{ label: "中".repeat(175_000) }] },
        { inputs: [{ label: Number.MAX_SAFE_INTEGER + 1 }] }, { source: defaultJob.source + "/*" + "中".repeat(350000) + "*/" },
    ]) rejected(await runSandbox({ ...defaultJob, ...patch }), ["limit", "contract_invalid"], "input limits")
    matches(await run(defaultJob.source + "/*" + "中".repeat(5462) + "*/"), ["test"], "large legal source")
    matches(await run("function transform() { return '中'.repeat(1400) }"), ["中".repeat(1400)], "UTF-8 text output")
    rejected(await run("function transform() { return '中'.repeat(90000) }"), ["limit"], "oversize text output")
    rejected(await run("function transform() { return 'a'.repeat(1500) }", {
        inputs: Array.from({ length: 200 }, () => ({ label: "" })),
    }), ["limit"], "total output")
    await partitionChecks()
    for (const [label, source] of [
        ["loop", "function transform() { while (true) {} }"],
        ["recursion", "function transform() { return transform() }"],
        ["allocation", "function transform() { return 'x'.repeat(32*1024*1024) }"],
    ] as const) {
        const start = performance.now()
        rejected(await run(source), label === "loop" ? ["limit"] : ["limit", "runtime_error"], label)
        assert(performance.now() - start < 4000, label + ": termination too late")
        matches(await runSandbox(defaultJob), ["test"], label + " recovery")
    }
    const controller = new AbortController()
    const active = runSandbox({ ...defaultJob, source: "function transform() { while (true) {} }" }, controller.signal)
    await delay(15)
    controller.abort()
    rejected(await active, ["cancelled"], "abort running")
    rejected(await runSandbox(defaultJob, controller.signal), ["cancelled"], "abort before start")
    matches(await runSandbox(defaultJob), ["test"], "abort recovery")
}

// All paths share an input. Only scripted paths replace matching labels.
const inputs = Array.from({ length: 200 }, (_, i) => ({ label: (i % 2 ? "a" : "b") + i }))
const expected = inputs.map(({ label }) => label.startsWith("a") ? "-" : label)
const jobs = {
    value: 'function transform(v) { return v.startsWith("a") ? "-" : v }',
    row: 'function transform(r) { return r.label.startsWith("a") ? "-" : r.label }',
    page: 'function transform(rows) { return rows.map((r,index) => ({index, value:r.label.startsWith("a") ? "-" : r.label})) }',
}

async function batch(mode: Mode, signal?: AbortSignal, rows = inputs) {
    if (mode === "raw") {
        const values = rows.map(({ label }) => label)
        return { ok: true as const, values }
    }
    return runSandbox({ ...defaultJob, scope: mode, inputs: rows, source: jobs[mode] }, signal)
}

const longTasks: PerformanceEntry[] = []
const observer = new PerformanceObserver((records) => longTasks.push(...records.getEntries()))
observer.observe({ type: "longtask" })

function heap() {
    const value = performance as Performance & { memory?: { usedJSHeapSize: number } }
    return value.memory?.usedJSHeapSize ?? null
}

async function benchmark(mode: Mode, count: number, size = inputs.length) {
    await delay(0)
    const rows = inputs.slice(0, size)
    const outputs = mode === "raw" ? rows.map(({ label }) => label) : expected.slice(0, size)
    const start = performance.now()
    const elapsed: number[] = []
    const prepare: number[] = []
    const execute: number[] = []
    const failures: { index: number; code: Code; ms: number }[] = []
    const dispatch = Worker.prototype.postMessage
    let dispatchedAt = 0
    // Record when the last partition is dispatched, including reused Workers.
    Worker.prototype.postMessage = function (this: Worker, message: unknown, options?: Transferable[] | StructuredSerializeOptions) {
        if (message && typeof message === "object" && "job" in message) dispatchedAt = performance.now()
        Reflect.apply(dispatch, this, [message, options])
    }
    let peak = 0
    try {
        for (let i = 0; i < count; i++) {
            const before = performance.now()
            const result = await batch(mode, undefined, rows)
            const after = performance.now()
            elapsed.push(after - before)
            if (dispatchedAt >= before) {
                prepare.push(dispatchedAt - before)
                execute.push(after - dispatchedAt)
            }
            if (result.ok) matches(result, outputs, mode)
            else failures.push({ index: i, code: result.code, ms: elapsed[i]! })
            peak = Math.max(peak, heap() ?? 0)
            if (mode === "raw") await delay(0)
        }
    } finally {
        Worker.prototype.postMessage = dispatch
    }
    await delay(10)
    const tasks = longTasks.filter((entry) => entry.startTime >= start).map((entry) => entry.duration)
    return { elapsed, prepare, execute, peak, failures, longTasks: tasks }
}

async function cancel(mode: Mode, count: number) {
    const before = heap()
    let peak = 0
    for (let i = 0; i < count; i++) {
        const abort = new AbortController()
        const pending = batch(mode, abort.signal)
        // Alternate cancellation while queued and after the cached-engine continuation
        // has created or dispatched to a Worker. Do not await cancellation before replacing.
        if (i % 2) await Promise.resolve()
        abort.abort()
        const fresh = runSandbox({ ...defaultJob, inputs: [{ label: String(i) }] })
        rejected(await pending, ["cancelled"], "obsolete " + mode)
        matches(await fresh, [String(i)], "replacement " + mode)
        peak = Math.max(peak, heap() ?? 0)
    }
    await delay(100)
    return { before, peak, after: heap() }
}

Object.assign(window, {
    transformHarness: { check, benchmark, cancel, memoryProbe, probe: () => runSandbox(defaultJob), heap },
})
