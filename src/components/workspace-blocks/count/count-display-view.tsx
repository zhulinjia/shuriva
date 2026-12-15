import type { ComponentType, ReactNode } from "react"
import type { z } from "zod"

type Count = string | number

export type CountDisplayView<Id extends string = string> = {
    type: Id
    propertyLabels: Readonly<Record<string, string | undefined>>
    render: (count: Count, props: unknown) => ReactNode
}

export function registerCountDisplay<Id extends string, Props>(
    definition: { type: Id; propsSchema: z.ZodType<Props> },
    View: ComponentType<{ count: Count; props: Props }>,
    propertyLabels: Partial<Record<keyof Props & string, string>> = {},
): CountDisplayView<Id> {
    return {
        type: definition.type,
        propertyLabels,
        render(count, props) {
            const parsed = definition.propsSchema.safeParse(props)
            if (!parsed.success) {
                return <p role="alert" className="p-5 text-sm text-destructive">计数卡的展示配置无效。</p>
            }
            return <View count={count} props={parsed.data} />
        },
    }
}
