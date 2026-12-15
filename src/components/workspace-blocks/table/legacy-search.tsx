import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select"

// v1 tables allow a single ad-hoc search, independent of v2 configured controls.
export function LegacySearch({ fields, onSearch }: {
    fields: readonly string[]
    onSearch: (filter?: { field: string; value: string }) => void
}) {
    return (
        <form
            className="flex max-w-full flex-wrap gap-2"
            onSubmit={(event) => {
                event.preventDefault()
                const form = new FormData(event.currentTarget)
                const field = form.get("field")
                const value = form.get("search")
                const filter = typeof field === "string" && typeof value === "string" && value ? { field, value } : undefined
                onSearch(filter)
            }}
        >
            <NativeSelect
                aria-label="搜索字段"
                className="max-w-36"
                name="field"
                defaultValue={fields[0]}
            >
                {fields.map((field) => (
                    <NativeSelectOption key={field} value={field}>
                        {field}
                    </NativeSelectOption>
                ))}
            </NativeSelect>
            <Input
                className="h-8 w-36"
                aria-label="搜索内容"
                placeholder="输入搜索关键词"
                name="search"
            />
            <Button type="submit" variant="outline">搜索</Button>
        </form>
    )
}
