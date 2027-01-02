import { useContext, useEffect, useId, useRef, useState, type RefObject } from "react"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select"
import { Textarea } from "@/components/ui/textarea"
import type { TransformSpec } from "@shared/schemas/browser-transform"
import { displayText } from "@shared/transform-result"
import { TransformHost } from "./host"
import { targetFields, type Trial } from "./trial"
import { useScriptEditor, type EditorProps, type FieldEditorProps } from "./use-script-editor"

export default function TransformEditor({ finalFocus, initialField, ...props }: EditorProps & {
    finalFocus?: RefObject<HTMLButtonElement | null>; initialField?: string
}) {
    const { component, close } = props
    const host = useContext(TransformHost)!
    const candidate = host.candidate?.componentId === component.id ? host.candidate : undefined
    const fields = targetFields(props)
    const [selectedField, setField] = useState(initialField ?? component.transforms?.[0]?.target ?? fields[0])
    const field = candidate?.spec.target ?? selectedField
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
    field, candidate, onField, fields, editor,
}: Pick<FieldEditorProps, "field" | "candidate" | "fields" | "onField"> & {
    editor: ReturnType<typeof useScriptEditor>
}) {
    const { host, busy, spec } = editor
    const targetId = useId()
    const scopeId = useId()
    const outputId = useId()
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
            {host.enabled && spec && <>
                <div className="min-w-0 space-y-1.5">
                    <label htmlFor={scopeId} className="block text-label">处理范围</label>
                    <NativeSelect id={scopeId} className="w-full" value={spec.scope} disabled>
                        <NativeSelectOption value={spec.scope}>{scopeNames[spec.scope]}</NativeSelectOption>
                    </NativeSelect>
                </div>
                <div className="min-w-0 space-y-1.5">
                    <label htmlFor={outputId} className="block text-label">返回类型</label>
                    <NativeSelect id={outputId} className="w-full" value={spec.output} disabled>
                        <NativeSelectOption value={spec.output}>{spec.output === "text" ? "文本" : "数值"}</NativeSelectOption>
                    </NativeSelect>
                </div>
            </>}
        </div>
    )
}

function FieldEditor(props: FieldEditorProps) {
    const { field, candidate, close } = props
    const id = useId()
    const editor = useScriptEditor(props)
    const { host, bound, spec, source, loadError, reload, busy, trial, error, notice, remove, canRun, act,
        confirmRemoval } = editor
    const different = bound && spec && (bound.scope !== spec.scope || bound.output !== spec.output ||
        bound.lookup !== spec.lookup || JSON.stringify(bound.fields) !== JSON.stringify(spec.fields))
    return (
        <>
            <div className="min-h-0 space-y-3 overflow-y-auto overscroll-contain p-4 sm:px-5">
                <ScriptTarget field={field} candidate={candidate} fields={props.fields} onField={props.onField} editor={editor} />
                {host.enabled && !spec && <p className="text-label text-muted-foreground">
                    此字段尚未绑定显示脚本。请在 AI 工作台助手中描述需要的显示效果，生成后可试运行并确认启用。
                </p>}
                {host.enabled && spec && <>
                    {different && bound && <ScopeChange previous={bound} next={spec} />}
                    <div className={trial ? "grid min-w-0 gap-3 sm:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]" : "space-y-3"}>
                        <div className="min-w-0 space-y-1.5">
                            <div className="flex items-center justify-between">
                                <label htmlFor={id} className="text-label">脚本源码</label>
                                <span className="text-caption text-muted-foreground">JavaScript</span>
                            </div>
                            <Textarea id={id} aria-describedby={id + "-hint"} value={source ?? ""} spellCheck={false}
                                autoComplete="off" readOnly
                                className="h-[clamp(8rem,29dvh,16rem)] field-sizing-fixed resize-none bg-muted/25 p-3 font-mono text-xs leading-5 md:text-xs"
                                placeholder={loadError ? "源码加载失败" : "正在加载脚本…"} />
                        </div>
                        {trial && <TrialPreview values={trial.values} />}
                    </div>
                    <p id={id + "-hint"} className="text-caption text-muted-foreground">
                        {describeScope(spec)}。如需修改，请告诉 AI 工作台助手。
                    </p>
                    {loadError && <div role="alert" className="flex items-center gap-2 text-label text-destructive">
                        <span className="min-w-0 wrap-anywhere">{loadError}</span>
                        <Button type="button" size="sm" variant="outline" disabled={!!busy} onClick={reload}>重新加载</Button>
                    </div>}
                    {!trial && <p className="text-caption text-muted-foreground">
                        {props.readSnapshot ? "试运行使用当前快照，不重复请求业务接口。" : "试运行会刷新当前数据。"}脚本在浏览器中执行，不修改数据库。
                    </p>}
                </>}
                {host.enabled && spec && !props.ready && <p className="text-label text-muted-foreground">请先加载当前数据。有关联时，请在上级表格选择一条记录。</p>}
                {!host.enabled && <p className="text-label">实例已关闭脚本运行。仍可暂停或移除已有配置。</p>}
            </div>
            <div className="shrink-0 space-y-2 border-t px-4 py-3 sm:px-5">
                {error && <p role="alert" className="text-label wrap-anywhere text-destructive">{error}</p>}
                {notice && <p role="status" className="text-label wrap-anywhere">{notice}</p>}
                {remove && <p role="alert" className="text-label">移除后将显示授权原值。</p>}
                <div className="flex flex-wrap items-center justify-end gap-2">
                    {bound && !candidate && <div className="mr-auto flex gap-1">
                        <Button type="button" variant="ghost" size="sm" disabled={!!busy} onClick={() => void act("pause")}>暂停脚本</Button>
                        <Button type="button" variant="ghost" size="sm" className="text-destructive" disabled={!!busy || host.locked}
                            onClick={confirmRemoval}>{busy === "remove" ? "移除中…" : remove ? "确认移除" : "移除脚本"}</Button>
                    </div>}
                    <div className="flex flex-wrap justify-end gap-2">
                        <Button type="button" variant="ghost" size="sm" onClick={() => close()} disabled={busy === "apply" || busy === "remove"}>取消</Button>
                        {host.enabled && spec && !remove && <>
                            {trial
                                ? <Button type="button" variant="outline" size="sm" disabled={!canRun || !props.ready} onClick={() => void act("trial")}>重新试运行</Button>
                                : <Button type="button" variant="outline" size="sm" disabled={!canRun} onClick={() => void act("check")}>检查语法</Button>}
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
                    <span className="text-foreground">{displayText(value)}</span>
                </li>)}
            </ol>
        </section>
    )
}

const scopeNames = { value: "单个值", row: "同一行", page: "当前结果" }

function describeScope(spec: TransformSpec) {
    const fields = spec.fields?.join("、") ?? (spec.scope === "value" ? spec.target : "全部已授权字段")
    return [scopeNames[spec.scope], fields, spec.lookup && "私有映射", spec.output === "text" ? "文本" : "数值"].filter(Boolean).join(" · ")
}

function ScopeChange({ previous, next }: { previous: TransformSpec; next: TransformSpec }) {
    return <section className="space-y-1 rounded-md border bg-muted/40 p-3 text-label wrap-anywhere">
        <p className="font-medium">启用将替换原脚本，请核对处理范围和返回类型。</p>
        <p>原配置　{describeScope(previous)}</p>
        <p>新配置　{describeScope(next)}</p>
    </section>
}
