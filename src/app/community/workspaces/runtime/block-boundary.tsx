import { Component, type ReactNode } from "react"
import type { WorkspaceDocument } from "@shared/schemas/workspace"
import { Button } from "@/components/ui/button"
import { reportRuntime } from "@/services/api/log-center"

type Props = {
    componentId: string
    workspace: { id: string; revision: number } | null
    document: WorkspaceDocument
    children: ReactNode
}

// A rendering failure is local to the block. Never forward the exception or React stack.
export class BlockBoundary extends Component<Props> {
    state = { failed: false, document: this.props.document }

    static getDerivedStateFromProps({ document }: Props, state: { document: WorkspaceDocument }) {
        return document === state.document ? null : { failed: false, document }
    }

    static getDerivedStateFromError() { return { failed: true } }

    componentDidCatch() {
        if (this.props.workspace) reportRuntime(this.props.workspace, "render_failure", this.props.componentId)
    }

    render() {
        if (!this.state.failed) return this.props.children
        return <div role="alert" className="flex items-center gap-2 p-3 text-sm text-destructive">
            组件显示失败
            <Button variant="outline" size="sm" onClick={() => this.setState({ failed: false })}>重试显示</Button>
        </div>
    }
}
