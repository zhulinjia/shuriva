import { useState } from "react"
import { Button } from "@/components/ui/button"
import { NativeSelect } from "@/components/ui/native-select"
import { templates, periods, comparisons, intervals, initialTemplate, templateRequest, detailRequest } from "./business-template"

function Choice<T extends string>({ title, items, value, select }: {
    title: string; items: Record<T, string>; value: T; select: (value: T) => void
}) {
    return <label className="grid min-w-0 gap-1 text-label">{title}
        <NativeSelect value={value} className="w-full" onChange={e => {
            const key = e.target.value
            if (Object.hasOwn(items, key)) select(key as T)
        }}>
            {Object.entries<string>(items).map(([key, name]) => <option key={key} value={key}>{name}</option>)}
        </NativeSelect>
    </label>
}

const subjects = { users: templates.users.name, orders: templates.orders.name, revenue: templates.revenue.name }

export function TrendTemplate({ generating, applyExample }: { generating: boolean; applyExample: (text: string) => void }) {
    const [options, setOptions] = useState(initialTemplate)
    const prompt = templateRequest(options)
    return (
        <fieldset aria-label="趋势分析设置" className="mt-4 grid min-w-0 gap-4 rounded-xl border bg-card p-4 text-sm sm:p-5" disabled={generating}>
            <div className="grid min-w-0 grid-cols-2 gap-3 @min-[540px]:grid-cols-4">
                <Choice title="业务指标" items={subjects} value={options.kind} select={kind => setOptions({ ...options, kind })} />
                <Choice title="统计范围" items={periods} value={options.period} select={period => setOptions({ ...options, period })} />
                <Choice title="时间粒度" items={intervals} value={options.unit} select={unit => setOptions({ ...options, unit })} />
                <Choice title="对比方式" items={comparisons} value={options.compare} select={compare => setOptions({ ...options, compare })} />
            </div>
            <p aria-live="polite" className="rounded-md bg-muted/60 p-3 leading-6 wrap-anywhere">{prompt}</p>
            <details>
                <summary className="cursor-pointer text-sm">建图后如何查看明细？</summary>
                <p className="mt-2 text-muted-foreground">可先复制下面的需求。核对趋势图后，再发给工作台助手。</p>
                <p className="mt-1 select-all leading-6 wrap-anywhere">{detailRequest(options.kind)}</p>
            </details>
            <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-label text-muted-foreground">填入后可继续编辑，不会自动发送。</span>
                <Button type="button" onClick={() => applyExample(prompt)}>填入需求</Button>
            </div>
        </fieldset>
    )
}
