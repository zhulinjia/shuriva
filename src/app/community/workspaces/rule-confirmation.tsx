import { useState } from "react"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import { semanticsSchema, type BusinessRuleProposal } from "@shared/schemas/source-semantics"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog"
import { createClientId } from "@/lib/client-id"
import { getDatasourceSchema, saveDatasourceMetadata } from "@/services/api/datasources"
import { ApiError } from "@/services/api/http"
import { refreshSourceContent } from "../queries"

class RuleConflict extends Error {}

async function confirmRule(proposal: BusinessRuleProposal) {
    const { sourceId, sourceRevision, tableName, field, label, fingerprint } = proposal
    const { tables, preferences, warnings, fileRevision } = await getDatasourceSchema(sourceId)
    if (preferences.revision !== sourceRevision || fileRevision !== proposal.fileRevision) {
        throw new RuleConflict("数据源版本已变化，请让助手重新生成建议。")
    }
    const table = tables.find(item => item.name === tableName)
    if (warnings.length || !table || table.fingerprint !== fingerprint || (field && !table.columns.some(column => column.name === field))) {
        throw new RuleConflict("表结构已变化或读取不完整，请刷新数据源后重新生成建议。")
    }
    const existing = preferences.semantics ?? []
    if (existing.some(rule => rule.table === tableName && rule.field === field && rule.label === label)) {
        throw new RuleConflict("已存在同名规则，未覆盖。请在数据源的「业务规则」中查看或修改。")
    }
    const { description, aliases, unit, timeZone, dictionary } = proposal
    const next = semanticsSchema.safeParse([...existing, {
        id: createClientId(), status: "confirmed", table: tableName, field, fingerprint,
        label, description, aliases, unit, timeZone, dictionary,
    }])
    if (!next.success) throw new RuleConflict("无法添加这条规则，请在数据源中核对规则内容和数量。")
    await saveDatasourceMetadata(sourceId, { ...preferences, semantics: next.data }, proposal.fileRevision)
}

function failureMessage(error: Error) {
    if (error instanceof RuleConflict) return error.message
    if (error instanceof ApiError) {
        if (error.status === 409) return "数据源配置或结构已变化，请让助手重新生成建议。"
        if (error.status === 403 || error.status === 404) return "无法访问此数据源，请检查连接和权限。"
        if (error.status === 400) return "无法保存，请在数据源中核对规则设置。"
    }
    return "未能确认保存结果，请先在数据源的「业务规则」中核对。"
}

function RuleDetails({ rule }: { rule: BusinessRuleProposal }) {
    return <dl className="grid min-h-0 grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 overflow-y-auto break-words wrap-anywhere [&>dt]:text-muted-foreground">
        <dt>数据源</dt><dd>{rule.sourceName}</dd>
        <dt>表</dt><dd>{rule.tableName}</dd>
        {rule.field && <><dt>字段</dt><dd>{rule.field}</dd></>}
        <dt>业务术语</dt><dd className="font-medium">{rule.label}</dd>
        {rule.description && <><dt>说明</dt><dd className="whitespace-pre-wrap">{rule.description}</dd></>}
        {!!rule.aliases?.length && <><dt>别名</dt><dd>{rule.aliases.join("、")}</dd></>}
        {rule.unit && <><dt>单位</dt><dd>{rule.unit}</dd></>}
        {rule.timeZone && <><dt>时区</dt><dd>{rule.timeZone}</dd></>}
        {!!rule.dictionary?.length && <><dt>枚举字典</dt><dd>
            {rule.dictionary.map(entry => <div key={entry.value} className="whitespace-pre-wrap">{entry.value} → {entry.label}</div>)}
        </dd></>}
    </dl>
}

type Props = { proposal: BusinessRuleProposal; active: boolean; disabled: boolean; selected: boolean; onSaved?: (receipt: string) => void }

export function RuleConfirmation({ proposal, active, disabled, selected, onSaved }: Props) {
    const [open, setOpen] = useState(false)
    const client = useQueryClient()
    const save = useMutation({
        mutationFn: async () => {
            await confirmRule(proposal)
            return `已保存业务规则「${proposal.label}」。${selected ? "数据源已更新，如需指定表请重新选择。" : ""}`
        },
        retry: false,
        networkMode: "always",
        onSuccess(receipt) {
            setOpen(false)
            refreshSourceContent(client, proposal.sourceId, "rule")
            onSaved?.(receipt)
        },
    })
    if (save.isSuccess) return <p role="status" className="text-success">{save.data}</p>
    return <div className="grid min-w-0 justify-items-start gap-2">
        <p>助手建议新增业务规则「{proposal.label}」。</p>
        {active && <Dialog open={open} onOpenChange={next => { if (!save.isPending) setOpen(next) }}>
            <DialogTrigger render={<Button type="button" variant="outline" size="sm" disabled={disabled} />}>审阅规则</DialogTrigger>
            <DialogContent className="flex max-h-[90dvh] flex-col sm:max-w-md" showCloseButton={!save.isPending}>
                <DialogHeader>
                    <DialogTitle>确认新增业务规则</DialogTitle>
                    <DialogDescription>保存后，使用此数据源的工作台可在授权范围内向 AI 提供该规则。不会修改业务记录。</DialogDescription>
                </DialogHeader>
                <RuleDetails rule={proposal} />
                {save.isError && <p role="alert" className="text-destructive">{failureMessage(save.error)}</p>}
                <DialogFooter>
                    <Button type="button" variant="outline" disabled={save.isPending} onClick={() => setOpen(false)}>取消</Button>
                    <Button type="button" disabled={disabled || save.isPending || save.isError} onClick={() => save.mutate()}>
                        {save.isPending ? "正在保存…" : "确认新增"}
                    </Button>
                </DialogFooter>
            </DialogContent>
        </Dialog>}
    </div>
}
