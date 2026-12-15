# 表达式候选库对照实验

2026-12-15 · [返回数据处理层方案](../architecture/data-processing-plan.md)

**结论**　四个候选库都能做简单文本判断。需要用户手写表达式时，优先试点 `@marcbachmann/cel-js` 的受限环境、解析和类型检查。首批展示规则由项目直接执行。外部解析器不进入浏览器的日常渲染链路，第三方内部对象不成为存储格式。

## 1. 验证了什么

Windows 上使用 Node.js 24.19.0、pnpm 12.14.0 和独立临时目录。锁定直接依赖，安装禁用生命周期脚本。测试仅处理字符串和整数常量，没有生成业务记录、读取项目配置、调用模型或连接九头虫。运行权限仅开放临时目录文件读取。下表是一次本机观测，不能当作真实页面性能、兼容性或安全认证。

| 实现 | 本地后缀判断 | 未声明变量在未选分支 | 加法结果 | 每批 200 次中位耗时 |
| --- | --- | --- | --- | --- |
| 直接 JS 条件，作为开销基线 | 8/8 | 未比较 | 未比较 | 0.018 ms |
| [@marcbachmann/cel-js 8.0.0](https://www.npmjs.com/package/@marcbachmann/cel-js/v/8.0.0) · MIT | 8/8 | 显式 `check()` 在准备期报错 | `9007199254740993n` | 0.122 ms |
| [@bufbuild/cel 0.6.2](https://www.npmjs.com/package/@bufbuild/cel/v/0.6.2) · Apache-2.0 | 8/8 | 命中时返回短横线，走到缺失变量时返回 CelError | `9007199254740993n` | 0.363 ms |
| [json-logic-js 2.0.5](https://www.npmjs.com/package/json-logic-js/v/2.0.5) · MIT | 8/8 | 命中时返回短横线，另一分支返回 null | `9007199254740992` | 0.213 ms |
| [jsonata 2.3.3](https://www.npmjs.com/package/jsonata/v/2.3.3) · MIT | 8/8 | 命中时返回短横线，另一分支返回 undefined | `9007199254740992` | 3.213 ms |

- 统一语义为区分大小写的字面后缀 `.end`，命中返回 `-`，否则保持原字符串。按 8 个探针循环生成 200 个输入，每批必须命中 75 次。预热 3 批，取随后 21 批的中位数。测热执行，排除加载、解析、编译、渲染、数据库及网络。JSONata 逐条等待异步结果，其他路径同步运行。直接 JS 是手写基线，不代表拟建解释器性能。微秒级差距受运行顺序、预热和机器负载影响，不作为淘汰依据。
- 缺失变量探针使用 `s.endsWith(".end") ? "-" : missingName` 的等价写法。这里只比较下方 API 组合，不推断库的其他用法也缺少校验。显式类型检查让未走到的分支也受到约束。使用 [CEL Environment](https://github.com/marcbachmann/cel-js) 时必须禁用未声明的动态变量。两个 CEL 实现都不能靠传入任意对象获得项目字段授权。
- 求和探针为 `9007199254740992 + 1`。结果说明需在输入边界保留精度。两款 CEL 的整数返回 BigInt，跨 JSON 边界还需显式编码。此项不证明它们可精算十进制货币。已有精确金额格式化逻辑应保留，绝不以 Number 来回传递大整数或金额。
- 第二个实验只将 `s.startsWith("A") && s.endsWith(".end") ? "-" : s` 的有限节点复制到小型 JSON 树，序列化后用独立分派函数求值。8 组输入与 CEL 和直接条件的结果一致。拒绝 6 类不受支持输入，覆盖未声明变量、错误参数类型、字符串相加、动态参数、空后缀与非文本根。该树只验证可转换性，要求根为条件、命中返回非空常量、回退为原字段，条件限同一已声明变量和非空字面参数。实验不涉及业务协议的版本、预算、授权、原有字典和链接渲染。该版本的已检查 AST 直接 `JSON.stringify` 遇到循环引用，不能直接持久化。
- 此次未测试任意用户脚本、浏览器打包、跨数据库等价、负载与异常隔离。后续试点需核查上游维护、许可证、依赖与已公开风险，锁版本后复跑兼容性用例。包版本与许可来自官方注册表和发布包，临时锁文件还解析到 `@bufbuild/cel-spec`、`@bufbuild/re2` 0.6.2 及 `@bufbuild/protobuf` 2.17.0。

## 2. 如何复跑

仅在新建的项目外临时目录使用以下清单。对照实验在项目外完成。后续实施只引入 `@marcbachmann/cel-js` 8.0.0 作为服务端公式编辑依赖。首次使用 `pnpm install --ignore-scripts` 并保留临时锁文件，以后按该锁文件安装。将下方脚本保存为同目录的 `compare.mjs`，从该目录运行 `node --permission --allow-fs-read=. compare.mjs`。结果以正确性、返回类型和拒绝阶段比对，耗时可变。

```json
{
  "name": "shuriva-comparison",
  "private": true,
  "type": "module",
  "dependencies": {
    "@bufbuild/cel": "0.6.2",
    "@marcbachmann/cel-js": "8.0.0",
    "jsonata": "2.3.3",
    "json-logic-js": "2.0.5"
  }
}
```

<details>
<summary>可复现实验脚本，仅使用固定常量</summary>

```js
import {Environment} from '@marcbachmann/cel-js'
import * as buf from '@bufbuild/cel'
import logic from 'json-logic-js'
import jsonata from 'jsonata'
import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
const env = new Environment({ unlistedVariablesAreDyn: false, limits: { maxAstNodes: 64, maxDepth: 12, maxCallArguments: 8 } })
    .registerVariable('s', 'string')
const bEnv = buf.celEnv({ variables: { s: buf.CelScalar.STRING } })
const cel = 's.endsWith(".end") ? "-" : s'
const scalar = {var:'s'}
const jl = {if:[{'===':[{substr:[scalar,-4]},'.end']},'-',scalar]}
const ja = '$substring(s,-4) = ".end" ? "-" : s'
const engines = [
    ['direct JS', () => ({s}) => s.endsWith('.end') ? '-' : s],
    ['cel-js', (src=cel) => {const f=env.parse(src);if(!f.check().valid)throw Error("type check");return f}],
    ['buf', (src=cel) => buf.plan(bEnv, buf.parse(src))],
    ['JsonLogic', (expr=jl) => input=>logic.apply(expr,input)],
    ['JSONata', (src=ja) => {const e=jsonata(src,{stack:128,timeout:100,sequence:256});return input=>e.evaluate(input)}],
]
const probes = ['a.end','b.END','.end','a.end.x','', 'end','a.end ','1.2.end']
const expected = ['-','b.END','-','a.end.x','','end','a.end ','-']
const samples=Array.from({length:200},(_,i)=>({s:probes[i%probes.length]}))
for(const [name,compile] of engines) {
    const fn=compile()
    for (let i=0;i<probes.length;i++) assert.equal(await fn({s:probes[i]}),expected[i])
    const asyncFn=name==='JSONata'
    const times=[]
    for(let j=0;j<24;j++){
        const start=performance.now()
        let hits=0
        for(const sample of samples) if((asyncFn ? await fn(sample) : fn(sample))==='-') hits++
        const ms=performance.now()-start
        assert.equal(hits,75)
        if(j>=3)times.push(ms)
    }
    console.log(name,'8/8',times.sort((a,b)=>a-b)[10].toFixed(3),'ms/200')
}
const fail = 's.endsWith(".end") ? "-" : missingName'
const broken = [null, fail, fail,{if:[jl.if[0],'-',{var:'missingName'}]},'$substring(s,-4) = ".end" ? "-" : missingName']
const add = '9007199254740992 + 1'
for(let i=1;i<engines.length;i++){
    const [name,compile]=engines[i]
    if(name==='cel-js'){
        assert.throws(()=>compile(broken[i]),/type check/)
        console.log(name,'stopped during preparation')
    } else {
        const fn=compile(broken[i])
        const a=await fn({s:'a.end'})
        const b=await fn({s:'a'})
        assert.equal(a,'-')
        if(name==='buf') assert.equal(buf.isCelError(b),true)
        else assert.equal(b,name==='JsonLogic'?null:undefined)
        console.log(name,'unknown',a,buf.isCelError(b)?'CelError':String(b))
    }
    const sum=await compile(name==='JsonLogic'?{'+':[9007199254740992,1]}:add)({s:''})
    const isCel=name==='cel-js'||name==='buf'
    assert.equal(sum,isCel?9007199254740993n:9007199254740992)
    console.log(name,'integer',typeof sum,String(sum))
}

const source = 's.startsWith("A") && s.endsWith(".end") ? "-" : s'
const allowed = new Set(['startsWith', 'endsWith'])
function isCell(node) {
    return node.op==='id' && node.args==='s'
}
function isLiteral(node) {
    return node.op==='value' && typeof node.args==='string' && node.args.length>0
}
function condition(node) {
    if (node.op==='rcall') {
        const [name, base, args]=node.args
        if (allowed.has(name) && isCell(base) && args.length===1 && isLiteral(args[0])) {
            return {op:name, args:[{op:'cell'},{op:'literal',value:args[0].args}]}
        }
    }
    if (node.op==='&&' && node.args.length===2) return {op:'and',args:node.args.map(condition)}
    throw Error('outside subset')
}
function prepare(src) {
    const fn=env.parse(src)
    if (!fn.check().valid) throw Error('type')
    const root=fn.ast
    if (root.op!=='?:' || root.args.length!==3) throw Error('outside subset')
    const [test,hit,miss]=root.args
    if (!isLiteral(hit) || !isCell(miss)) throw Error('outside subset')
    const mapped={op:'if',args:[condition(test),{op:'literal',value:hit.args},{op:'cell'}]}
    return JSON.parse(JSON.stringify(mapped))
}
function apply(op,s) {
    const at=i=>apply(op.args[i],s)
    switch(op.op) {
        case 'cell': return s
        case 'literal': return op.value
        case 'startsWith': return at(0).startsWith(at(1))
        case 'endsWith': return at(0).endsWith(at(1))
        case 'and': return at(0) && at(1)
        case 'if': return at(0) ? at(1) : at(2)
        default: throw Error('unsupported')
    }
}
const plan=prepare(source)
const ref=env.parse(source)
assert.equal(ref.check().valid,true)
assert.throws(()=>JSON.stringify(ref.ast),/circular/i)
for(const s of ['A.end','A.end.X','B.end','A','a.end','ABC.end','A.end.end','']){
    const actual=apply(plan,s)
    assert.equal(actual,ref({s}))
    assert.equal(actual,s.startsWith('A') && s.endsWith('.end') ? '-' : s)
}
assert.throws(()=>prepare(fail),/type/)
assert.throws(()=>prepare('s.endsWith(3)'),/type/)
assert.throws(()=>prepare('s + ".end"'),/outside subset/)
assert.throws(()=>prepare('s.endsWith(s) ? "-" : s'),/outside subset/)
assert.throws(()=>prepare('s.endsWith("") ? "-" : s'),/outside subset/)
assert.throws(()=>prepare('s.startsWith("A")'),/outside subset/)
console.log('converted 8/8, rejected 6/6, circular AST confirmed')
```

</details>

## 3. 第三方技术依据

- [CEL 执行阶段](https://cel.dev/overview/cel-overview)和[语言定义](https://github.com/cel-expr/cel-spec/blob/master/doc/langdef.md)分开描述解析、检查、求值及函数语义。项目仍需裁剪允许的函数、参数和资源预算。
- [Buf CEL-ES](https://github.com/bufbuild/cel-es)提供可复用的求值计划，仓库标注 Beta。本次使用公开的 `parse` 与 `plan`，未接入外部 CEL 类型检查器。
- [JsonLogic 运算](https://jsonlogic.com/operations.html)和[扩展约束](https://jsonlogic.com/add_operation.html)适合比较 JSON 条件结构。扩展函数仍受宿主控制，数据访问、参数类型和预算需要项目校验。
- [JSONata 编程能力](https://docs.jsonata.org/programming)、[嵌入方式](https://docs.jsonata.org/embedding-extending)和[资源控制](https://docs.jsonata.org/guardrails)适用于嵌套数据处理。栈、时限、序列长度需要显式配置。
