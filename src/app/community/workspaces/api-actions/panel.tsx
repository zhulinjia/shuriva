import { useQuery, useQueryClient } from "@tanstack/react-query"
import type { ApiActionBinding } from "@shared/schemas/api-action"
import type { StoredWorkspace } from "@shared/schemas/workspace-response"
import { getDatasourceSchema } from "@/services/api/datasources"
import { useBlockStatus } from "@/components/workspace-blocks/shared/block-status"
import { resetWorkspaceResults, schemaQueryKey } from "../../queries"
import { useApiRecords } from "./use-api-records"
import { ReceiptList } from "./records"
import { ActionForm } from "./action-form"
import { recordOptions, type RecordOption } from "./transfer"

type Version = Pick<StoredWorkspace, "id" | "revision">

function Action({ binding, source, saved, enabled, records, options }: {
    binding: ApiActionBinding; source?: string; saved: Version | null
    options: RecordOption[]
    enabled: boolean; records: ReturnType<typeof useApiRecords>
}) {
    const client = useQueryClient()
    const { datasourceId, operationId } = binding
    const schema = useQuery({ queryKey: schemaQueryKey(datasourceId), queryFn: ({ signal }) => getDatasourceSchema(datasourceId, signal), retry: false })
    const operation = schema.data?.apiActions?.find(item => item.operationId === operationId && item.revision === binding.revision)
    useBlockStatus(schema.isFetching || schema.isPending ? "loading" : schema.isError || !operation ? "failed" : "ready")
    const blocked = records.data?.some(item => item.actionId === binding.id && ["unknown", "dispatching", "accepted"].includes(item.state))
    return <section aria-label={operation?.name ?? operationId} className="grid min-w-0 content-start gap-2 p-3 text-sm wrap-anywhere">
        <h2 className="font-medium">{operation?.name ?? operationId} <span className="text-xs text-muted-foreground">{source}</span></h2>
        {operation?.description && <p className="text-xs text-muted-foreground">{operation.description}</p>}
        {schema.isPending ? <p role="status">正在读取操作配置…</p>
            : schema.isError || !operation ? <p role="alert" className="text-xs text-destructive">操作已变更或不可用，请重新绑定。</p>
            : saved && <ActionForm target={{ workspaceId: saved.id, revision: saved.revision, actionId: binding.id }}
                operation={operation} options={options} destination={source ?? datasourceId}
                disabled={!enabled || !records.isSuccess || records.isFetching || !!blocked}
                refresh={changed => {
                    if (changed) resetWorkspaceResults(client, datasourceId)
                    void records.refetch()
                }} />}
        {blocked && <p className="text-xs text-warning">请先核对上次操作的结果。</p>}
    </section>
}

export default function ActionPanel({ actions, names, saved, enabled, fileSources, receiptId }: {
    fileSources?: string[]
    receiptId?: string
    actions: readonly ApiActionBinding[]; names: ReadonlyMap<string, string>; saved: StoredWorkspace | null; enabled: boolean
}) {
    const records = useApiRecords(saved?.id ?? receiptId)
    const options = saved ? recordOptions(saved.document, names).filter(o => !fileSources?.includes(o.query.datasourceId)) : []
    return <section aria-label="接口操作" className="mt-3 grid min-w-0 gap-1 rounded-lg border bg-card">
        <div className="grid min-w-0 grid-cols-[repeat(auto-fit,minmax(min(100%,20rem),1fr))]">
            {actions.map(binding => <Action key={binding.id} binding={binding} saved={saved} source={names.get(binding.datasourceId)}
                records={records} options={options} enabled={enabled} />)}
        </div>
        {saved || receiptId ? <div className="px-3 pb-2"><ReceiptList history={records} disabled={!receiptId && !enabled} /></div>
            : <p className="px-3 pb-3 text-xs text-muted-foreground">预览期间不可执行，请打开已保存的工作台。</p>}
    </section>
}
