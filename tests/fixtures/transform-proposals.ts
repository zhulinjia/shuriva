// Deterministic replies for the loopback model. Only the instruction goes
// through the assistant input. The script comes from the isolated writer.
function proposal(instruction: string, title: string, field: string, source: string, scope = "value", output = "text") {
    return { instruction, title, field, source, scope, output }
}

const list = (instruction: string, source: string, scope?: string) => proposal(instruction, "处理列表", "name", source, scope)
const named = (instruction: string, source: string, scope: string) => proposal(instruction, "按字段名读取", "状态 标签", source, scope)
const protectedKeys = (instruction: string, source: string, scope: string) => proposal(instruction, "排除受保护列", "状态 标签", source, scope)
const chart = (instruction: string, source: string, scope?: string) => proposal(instruction, "编号图", "id", source, scope, "number")

export const proposals = {
    count: proposal("计数值加一对括号", "聚合条数", "count", 'v => "(" + v + ")"'),
    scatter: proposal("为散点图金额加上记录编号", "散点图", "amount",
        'row => "user_id" in row ? -1 : row.payment_id + row.amount', "row", "number"),
    horizontal: proposal("条形图按状态显示均值或负总额", "条形图", "attempts",
        'row => row.state === "PAID" ? row.total / row.attempts : -row.total', "row", "number"),
    independent: proposal("独立列表名称前显示状态", "独立列表", "name", 'row => row.status + "-" + row.name', "row"),
    dynamicRow: proposal("逐行拼接查询字段", "动态同一行", "name", 'row => Object.values(row).join("-")', "row"),
    dynamicPage: proposal("在当前结果中拼接查询字段", "动态当前结果", "name",
        'rows => rows.map((row, index) => ({index, value: Object.values(row).join("-")}))', "page"),
    syntax: list("检查语法失败的显示脚本", "function transform("),
    async: list("检查异步函数", "async v => v"),
    multiple: list("检查多个函数", "function a(x) {return x} function b(x) {return x}"),
    missing: list("检查缺少函数入口", "const a = 1"),
    length: list("处理列表只显示带前缀的名称长度", 'const 隐藏 = v => "=safe-" + v.length; // 保留原文' + "\n".repeat(140) + "// 结尾"),
    replace: list("改成把名称和状态一起显示", 'function transform(row) { return row.name + " " + row.status }', "row"),
    error: list("试运行运行时异常的提案", "function transform() { throw Error('private-error') }"),
    plus: chart("编号加一", "function(input){\n  return input+1\n}"),
    invalid: chart("检查数值输出契约", "v => String(v)"),
    scale: chart("在当前结果中将编号显示为十倍", `function 扩大(rows) {
        return rows.map((row, index) => {
            if (Object.keys(row).sort().join() !== "id,name,status") throw Error()
            return { index, value: row.id * 10 }
        })
    }`, "page"),
    metric: proposal("序号中带上名称和状态", "首项编号", "id", 'row => "序号-" + row.id + "-" + row.name + "-" + row.status', "row"),
    detail: proposal("详情的名称只保留长度和状态", "首项详情", "name", 'r => "详情-" + r.name.length + "-" + (r.status ?? "受保护")', "row"),
    status: proposal("详情的状态前加上编号", "首项详情", "status", 'r => "name" in r ? "错误" : "状态-" + r.id + "-" + r.status', "row"),
    drawer: proposal("行详情的名称只保留长度并加前缀", "行详情", "name", 'function transform(v) { return "抽屉-" + v.length }'),
    namedRow: named("按字段名读取行内容并合并显示", `function(row) {
        if (Object.keys(row).length !== 10 || "v1" in row) throw Error()
        return [row.id, row.name, row["状态 标签"], row.index, row.a + row.b + row.c + row.d + row.e + row.f].join("-")
    }`, "row"),
    namedPage: named("在当前结果中显示状态和字段总数", 'rows => rows.map((row, index) => ({index, value: row["状态 标签"] + "-" + Object.keys(row).length}))', "page"),
    namedValue: named("状态只显示类型和原值", 'value => typeof value + "-" + value', "value"),
    indices: named("区分数据中的索引和当前页行号", 'rows => rows.map((row, index) => ({index, value: row["状态 标签"] + "-" + row.index + "-" + index}))', "page"),
    hide: proposal("隐藏第一条名称", "排除受保护列", "name", 'value => value.length === 5 && value.startsWith("A") ? "已隐藏" : value'),
    flag: proposal("数值前加标记", "排除受保护列", "b", 'value => "标记-" + value'),
    rowKeys: protectedKeys("逐行显示可读取的字段名", 'row => Object.keys(row).sort().join()', "row"),
    pageKeys: protectedKeys("在当前结果中显示可读取的字段名", 'rows => rows.map((row, index) => ({index, value: Object.keys(row).sort().join()}))', "page"),
}
