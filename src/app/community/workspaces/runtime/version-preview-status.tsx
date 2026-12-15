import { Component, type ReactNode } from "react"
import { BlockIssue } from "@/components/workspace-blocks/shared/block-status"

export class VersionPreviewBoundary extends Component<{ children: ReactNode }> {
    state = { failed: false }

    static getDerivedStateFromError() {
        return { failed: true }
    }

    render() {
        if (!this.state.failed) return this.props.children
        return (
            <p role="alert" className="p-4 text-label text-destructive">
                <BlockIssue status="failed" />
                此版本的组件未能加载，请刷新后重试或选择其他版本。
            </p>
        )
    }
}
