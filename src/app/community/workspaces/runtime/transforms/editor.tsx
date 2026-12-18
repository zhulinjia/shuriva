import { useContext, useEffect, useId, useRef, useState, type RefObject } from "react"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select"
import { Textarea } from "@/components/ui/textarea"
import type { TransformSpec } from "@shared/schemas/browser-transform"
import { TransformHost } from "./host"
import { targetFields, type Trial } from "./trial"
import { useScriptEditor, type EditorProps, type FieldEditorProps } from "./use-script-editor"

export default function TransformEditor({ finalFocus, ...props }: EditorProps & { finalFocus?: RefObject<HTMLButtonElement | null> }) {
    const { component, close } = props
    const host = useContext(TransformHost)!
    const candidate = host.candidate?.componentId === component.id ? host.candidate : undefined
    const fields = targetFields(props)
    const [manualField, setField] = useState(component.transforms?.[0]?.target ?? fields[0])
    const field = candidate?.spec.target ?? manualField
    const [saving, setSaving] = useState(false)
    const saved = props.context.scope.kind === "saved" ? props.context.scope.version
        : props.context.scope.kind === "draft" ? props.context.scope.baseline : undefined
    const digest = component.transforms?.find((binding) => binding.target === field)?.digest
    const fieldKey = JSON.stringify([saved?.id, saved?.revision, component.id, field, digest, host.enabled, candidate && host.proposalRef])
    return (
        <Dialog open onOpenChange={(open) => { if (!open && !saving) close() }}>
            <DialogContent
                finalFocus={finalFocus}
                className="flex max-h-[calc(100dvh-1.5rem)] min-w-0 flex-col gap-0 p-0 sm:max-w-3xl data-open:animate-none data-closed:animate-none"
                overlayClassName="bg-black/25 supports-backdrop-filter:backdrop-filter-none data-open:animate-none data-closed:animate-none"
                showCloseButton={!saving}
            >
                <DialogHeader className="shrink-0 gap-1.5 border-b px-4 py-3 sm:px-5 sm:py-4">
                    <div className="flex min-w-0 items-center gap-2 pr-7">
                        <DialogTitle className="shrink-0">显示脚本</DialogTitle>
                        <span className="truncate text-label text-muted-foreground" title={component.title}>{component.title}</span>
                    </div>
                    <DialogDescription className="text-xs">
                        仅改变当前组件的显示。搜索、筛选、排序和导出仍用原值。
                    </DialogDescription>
                </DialogHeader>
                <FieldEditor key={fieldKey} {...props} field={field} fields={fields} onField={setField}
                    candidate={candidate} saving={setSaving} />
            </DialogContent>
        </Dialog>
    )
}

function ScriptTarget({
    component, field, candidate, onField, fields, editor,
}: Pick<FieldEditorProps, "component" | "field" | "candidate" | "fields" | "onField"> & {
    editor: ReturnType<typeof useScriptEditor>
}) {
    const { host, busy, spec, changeSpec } = editor
    const targetId = useId()
    const scopeId = useId()
    const outputId = useId()
    const metric = component.type === "metric"
    return (
        <div className="grid min-w-0 grid-cols-2 gap-3 sm:grid-cols-[minmax(0,2fr)_minmax(0,1fr)_minmax(0,1fr)]">
            <div className="col-span-2 min-w-0 space-y-1.5 sm:col-span-1">
                <label htmlFor={targetId} className="block text-label">目标字段</label>
                <NativeSelect id={targetId} className="w-full min-w-0" value={field} title={field} autoFocus={!candidate}
                    disabled={!!busy || !!candidate} onChange={(event) => onField(event.target.value)}>
                    {fields.map((name) => (
                        <NativeSelectOption key={name} value={name}>{name}</NativeSelectOption>
                    ))}
                </NativeSelect>
            </div>
            {host.enabled && <>
                <div className="min-w-0 space-y-1.5">
                    <label htmlFor={scopeId} className="block text-label">处理范围</label>
                    <NativeSelect id={scopeId} className="w-full" value={spec.scope} disabled={!!busy} onChange={(e) => {
                        const scope = e.target.value as TransformSpec["scope"]
                        changeSpec({ ...spec, scope })
                    }}>
                        <NativeSelectOption value="value">单个值</NativeSelectOption>
                        <NativeSelectOption value="row">同一行</NativeSelectOption>
                        {(component.type === "chart" || component.type === "table") &&
                            <NativeSelectOption value="page">当前结果</NativeSelectOption>}
                    </NativeSelect>
                </div>
                <div className="min-w-0 space-y-1.5">
                    <label htmlFor={outputId} className="block text-label">返回类型</label>
                    {metric ? (
                        <NativeSelect id={outputId} className="w-full" value={spec.output} disabled={!!busy}
                            onChange={(e) => changeSpec({ ...spec, output: e.target.value as TransformSpec["output"] })}>
                            <NativeSelectOption value="text">纯文本</NativeSelectOption>
                            <NativeSelectOption value="number">数值</NativeSelectOption>
                        </NativeSelect>
                    ) : <output id={outputId} className="flex h-8 items-center rounded-lg bg-muted/60 px-2.5 text-sm">
                        {spec.output === "text" ? "纯文本" : "数值"}
                    </output>}
                </div>
            </>}
        </div>
    )
}

function FieldEditor(props: FieldEditorProps) {
    const { component, field, candidate, close } = props
    const id = useId()
    const editor = useScriptEditor(props)
    const { host, bound, spec, source, loadError, reload, busy, trial, error, notice, remove, canRun, act,
        changeSource, confirmRemoval } = editor
    const different = bound && (bound.scope !== spec.scope || bound.output !== spec.output)
    const replacing = component.type === "table" && component.columns?.some((c) => c.field === field && c.displayPlan)
    const multi = spec.scope !== "value"
    return (
        <>
            <div className="min-h-0 space-y-3 overflow-y-auto overscroll-contain p-4 sm:px-5">
                <ScriptTarget component={component} field={field} candidate={candidate} fields={props.fields} onField={props.onField} editor={editor} />
                {host.enabled && <>
                    {different && bound && <ScopeChange previous={bound} next={spec} />}
                    {replacing && <p className="text-label text-destructive">启用将替换本列的显示规则。试运行会读取原值。</p>}
                    <div className={trial ? "grid min-w-0 gap-3 sm:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]" : "space-y-3"}>
                        <div className="min-w-0 space-y-1.5">
                            <div className="flex items-center justify-between">
                                <label htmlFor={id} className="text-label">脚本源码</label>
                                <span className="text-caption text-muted-foreground">JavaScript</span>
                            </div>
                            <Textarea id={id} aria-describedby={id + "-hint"} value={source ?? ""} spellCheck={false}
                                autoComplete="off" disabled={!!busy || source === undefined}
                                className="h-[clamp(8rem,29dvh,16rem)] field-sizing-fixed resize-none bg-muted/25 p-3 font-mono text-xs leading-5 md:text-xs"
                                placeholder={source !== undefined ? exampleSource(spec) : loadError ? "源码加载失败" : "正在加载脚本…"}
                                onChange={(event) => changeSource(event.target.value)} />
                        </div>
                        {trial && <TrialPreview values={trial.values} />}
                    </div>
                    <p id={id + "-hint"} className="text-caption text-muted-foreground">
                        支持匿名函数、具名函数和箭头函数，参数名自定。
                        {spec.scope === "page" ? "每次查询自动传入当前结果的全部已授权字段。用 map 的第二个参数获取行号，按原顺序返回等长的 { index, value } 数组。"
                            : multi ? '每次查询自动传入同一行的全部已授权字段。字段名含空格时用 row["字段名"]。' : "参数是当前字段的原值。"}
                        {spec.scope === "page" ? "value" : "返回值"}可为 null。
                    </p>
                    {loadError && <div role="alert" className="flex items-center gap-2 text-label text-destructive">
                        <span className="min-w-0 wrap-anywhere">{loadError}</span>
                        <Button type="button" size="sm" variant="outline" disabled={!!busy} onClick={reload}>重新加载</Button>
                    </div>}
                    {!trial && <p className="text-caption text-muted-foreground">试运行会刷新当前数据，在浏览器中执行，不修改数据库。</p>}
                </>}
                {!props.ready && <p className="text-label text-muted-foreground">请先加载当前数据。有关联时，请在上级表格选择一条记录。</p>}
                {!host.enabled && <p className="text-label">实例已关闭脚本运行。仍可暂停或移除已有配置。</p>}
            </div>
            <div className="shrink-0 space-y-2 border-t px-4 py-3 sm:px-5">
                {error && <p role="alert" className="text-label wrap-anywhere text-destructive">{error}</p>}
                {notice && <p role="status" className="text-label wrap-anywhere">{notice}</p>}
                {remove && <p role="alert" className="text-label">移除后会恢复原有格式，可能显示原值。</p>}
                <div className="flex flex-wrap items-center justify-end gap-2">
                    {bound && !candidate && <div className="mr-auto flex gap-1">
                        <Button type="button" variant="ghost" size="sm" disabled={!!busy} onClick={() => void act("pause")}>暂停脚本</Button>
                        <Button type="button" variant="ghost" size="sm" className="text-destructive" disabled={!!busy || host.locked}
                            onClick={confirmRemoval}>{busy === "remove" ? "移除中…" : remove ? "确认移除" : "移除脚本"}</Button>
                    </div>}
                    <div className="flex flex-wrap justify-end gap-2">
                        <Button type="button" variant="ghost" size="sm" onClick={() => close()} disabled={busy === "apply" || busy === "remove"}>取消</Button>
                        {host.enabled && !remove && <>
                            {!trial && <Button type="button" variant="outline" size="sm" disabled={!canRun} onClick={() => void act("check")}>检查语法</Button>}
                            <Button type="button" size="sm" disabled={!canRun || !props.ready}
                                onClick={() => void act(trial ? "apply" : "trial")}>
                                {busy === "trial" ? "试运行中…" : busy === "apply" ? "保存中…" : trial ? (different ? "确认替换并启用" : "启用并应用") : "试运行"}
                            </Button>
                        </>}
                    </div>
                </div>
            </div>
        </>
    )
}

function exampleSource({ scope, output, target }: TransformSpec) {
    const member = /^[$_\p{ID_Start}][$\u200c\u200d\p{ID_Continue}]*$/u.test(target)
        ? "row." + target : "row[" + JSON.stringify(target) + "]"
    const convert = output === "text" ? "String" : "Number"
    if (scope === "page") return `function(rows) {
  return rows.map(function(row, index) {
    const value = ${member} == null ? null : ${convert}(${member})
    return { index, value }
  })
}`
    const key = scope === "row" ? member : "input"
    return `function(${scope === "row" ? "row" : "input"}) {
  if (${key} == null) return null
  return ${convert}(${key})
}`
}

function TrialPreview({ values }: Pick<Trial, "values">) {
    const preview = useRef<HTMLElement>(null)
    useEffect(() => {
        preview.current?.scrollIntoView({ block: "nearest" })
    }, [])
    return (
        <section ref={preview} className="min-w-0 space-y-1.5 text-label">
            <p role="status" className="font-medium">试运行成功 · 本次 {values.length} 行</p>
            <ol className="max-h-[clamp(8rem,29dvh,16rem)] list-decimal overflow-y-auto overscroll-contain rounded-lg border py-1 pr-2 pl-9 text-muted-foreground">
                {values.map((value, i) => <li key={i} className="py-1 whitespace-pre-wrap wrap-anywhere">
                    <span className="text-foreground">{value === undefined ? "未匹配" : value === null ? "—" : String(value)}</span>
                </li>)}
            </ol>
        </section>
    )
}

function describeScope(spec: TransformSpec) {
    const scope = { value: "单个值", row: "同一行", page: "当前结果" }[spec.scope]
    return [scope, spec.scope === "value" ? spec.target : "全部已授权字段", spec.output === "text" ? "文本" : "数值"].join(" · ")
}

function ScopeChange({ previous, next }: { previous: TransformSpec; next: TransformSpec }) {
    return <section className="space-y-1 rounded-md border bg-muted/40 p-3 text-label wrap-anywhere">
        <p className="font-medium">启用将替换原脚本，请核对处理范围和返回类型。</p>
        <p>原配置　{describeScope(previous)}</p>
        <p>新配置　{describeScope(next)}</p>
    </section>
}
