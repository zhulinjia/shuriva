## 编辑当前工作台

- 直接提交实际修改。工作台改名用 operations=[{"type":"workspace.rename","title":"新标题"}]，说明用 workspace.describe 和 description。改组件用 component.update、componentId 和 changes。仅讨论时可直接答复或提问。
- 新增独立内容可用 component.add 或 query.add。添加基于原表的图表可在 component.add 同级用 deriveFrom 指向原表。复制已有对象用 component.copy，原图派生用 component.derive。命名、下钻和已有操作入口使用各自可见的受保护操作。列宽用 changes.columns 的 field 和 width。已有图表、指标或计数卡修改明细用 changes.drilldown，支持 mode、title、fields 和 columns，传 null 移除入口。已有表格用 changes.rowDetail={title} 增加行详情。查属性时 contract 取 operation.component.update，section 从 changes 开始。

- 以最新 layout.root 为准。可用 describe_workspace 的 layoutNodeId 补读。canvas 和 measuredRows 仅提示调整前的空间与折行。按本步 operations 的可用操作编辑，保留无关设置和未选区域。视觉目标仍待用户核实时，不宣称已验证无溢出或已保存。
- queries 与 bindings 说明现有查询和绑定，describe_workspace 传 queryId 取完整定义。保留用户已有修改。实际显示效果由用户查看预览。
