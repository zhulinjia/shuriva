import { Search } from "lucide-react"
import type { WorkspaceConfig } from "@/services/mock"
import { Input } from "@/components/ui/input"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { OrdersFiltersContext, useOrdersView } from "./orders-view-context"

const DAYS = { "7": "近 7 天", "30": "近 30 天", all: "全部时间" }
const CHANNELS = { all: "全部支付渠道", 微信支付: "微信支付", 支付宝: "支付宝", Stripe: "Stripe" }
const SORTS = { date: "时间倒序", amount: "金额从高到低" }

export function OrderControls({
    structural = false,
    onConfigChange,
}: {
    structural?: boolean
    onConfigChange?: (patch: Partial<WorkspaceConfig>) => void
}) {
    const { available, search, days, channel, sort, setSearch, setDays, setChannel, setSort } = useOrdersView(OrdersFiltersContext)
    const disabled = structural || !available
    return (
        <>
            <div className="relative min-w-0">
                <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
                <Input
                    value={search}
                    onChange={(event) => setSearch(event.target.value)}
                    disabled={disabled}
                    placeholder={structural ? "接入查询后可搜索" : "搜索订单、客户或可见邮箱"}
                    aria-label="搜索订单、客户或可见邮箱"
                    className="h-9 w-full pl-8 text-label"
                />
            </div>
            <OrderFilterSelect
                label="订单时间范围"
                items={DAYS}
                value={days}
                disabled={!structural && !available}
                onChange={(value) => {
                    setDays(value)
                    if (structural) onConfigChange?.({ defaultDays: value })
                }}
            />
            <OrderFilterSelect label="支付渠道" items={CHANNELS} value={channel} disabled={disabled} onChange={setChannel} />
            <OrderFilterSelect label="订单排序" items={SORTS} value={sort} disabled={disabled} onChange={setSort} />
        </>
    )
}

function OrderFilterSelect<T extends string>({
    label,
    items,
    value,
    disabled,
    onChange,
}: {
    label: string
    items: Record<T, string>
    value: T
    disabled: boolean
    onChange: (value: T) => void
}) {
    return (
        <Select<T>
            items={items}
            value={value}
            disabled={disabled}
            onValueChange={(next) => {
                if (next !== null) onChange(next)
            }}
        >
            <SelectTrigger size="sm" className="h-9 w-full min-w-0 bg-card text-label" aria-label={label}>
                <SelectValue />
            </SelectTrigger>
            <SelectContent>
                {Object.entries<string>(items).map(([key, name]) => (
                    <SelectItem key={key} value={key}>{name}</SelectItem>
                ))}
            </SelectContent>
        </Select>
    )
}
