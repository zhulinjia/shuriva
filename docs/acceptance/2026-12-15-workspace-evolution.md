# 现有工作台追加统计与调整布局

验收基于 `ce0f80b` 之上的本地工作树。目标是在原表上方增加两个指标和一个每日趋势图。原表的查询、列配置和筛选应保持不变。一次成功修改只产生一个版本，可整体撤销。协议见[工作台生成架构](../architecture/workspace-generation-architecture.md)。

## 分阶段验证

| 阶段 | 入口与验收结果 |
| --- | --- |
| 工具调度 | 独立 QA 复现了工作台、字段读取重复时进展被误判的问题。六组调用次序复验通过。相同读取复用本轮引用，得到新证据后可继续提出修改。持续停滞时请求澄清，取消、权限和预算限制仍生效。见[调度回归](../../tests/server/assistant-repair.test.ts)。 |
| 增量编辑 | 一次提交两个查询、两张指标卡和趋势图。原表对象与原查询保留，删除最后一个使用者才清理其查询。重放校验拒绝无效锚点、越界字段、错误依赖及破坏受保护条件的替换。见[操作测试](../../tests/server/workspace-structure.test.ts)和[编辑边界](../../tests/server/assistant-edits.test.ts)。 |
| 动态布局 | 在隔离 Chrome 中验证宽屏指标并排，打开 AI 侧栏后按画布宽度重新排列。375 和 320 像素窄屏按单列显示。可用键盘移动、改宽、取消或一次应用，重开后配置保留。版本历史可查看变更和预览。见[组合流程](../../tests/workspace-increment.browser.js)。 |

## 数据与测试边界

真实验证使用已授权的 MySQL 来源和已配置的 DeepSeek，通过服务端助手和只读预览接口执行。只发送用户需求与允许的元数据。没有写入业务库或正式工作台，也未把密钥、记录或金额写入测试文件。

原始描述没有明确哪些交易属于会员充值、金额单位和币种。最终复测中助手提出了口径问题。以明确的技术验证条件补充原始目标后，模型返回一次增量编辑。两项原值统计分别返回一行，按日升序的趋势返回 30 个点，两个指标各占半行，图表整行，原表仍在最后。该结果仅证明查询和组合能力，会员充值业务口径待确认。模型决策具有变化性，单次通过不保证所有表述都能直接生成。

浏览器自动化使用独立临时实例、脚本模型和 SQLite，覆盖提交、单次自动保存、撤销、重做、刷新和历史预览。可运行 `pnpm build:app`、`pnpm check:build` 后执行 `pnpm test:browser workspace-increment assistant-repair assistant-continuation assistant-records assistant-edit workspace-count workspace-interactions table-transition`。浏览器自动化不会修改真实实例。

## 多轮选表与追加统计复验

在 Chrome 中从已有用户列表进入 AI 面板，读取交易表结构并点击「选择此表」。真实 DeepSeek 和 MySQL 通过项目原有授权链路运行。使用内存实例保存工作台副本和版本，正式实例只读。业务记录仅交给浏览器展示。

原路径把选表后的可见组件列表当作编辑目标。即使已有工作台，切换到另一张表后也可能无法发起修改。实测还遇到普通文字追问丢失初始目标、只提交查询却漏掉相应组件、模型步骤格式无效。现已分离可读取的结构与可追加的目标。保留原始任务及后续澄清，对符合限定条件的遗漏或格式错误最多纠正一次。权限、来源和统计条件校验继续生效。

| 最终真实浏览器路径 | 结果 |
| --- | --- |
| 5 轮，选表、原始追加要求、改图表、改顺序与宽度、改回折线图 | 模型直接生成统计，连续 4 次自动保存成功 |
| 6 轮，要求先确认口径，回答「全部记录都算充值，金额按原值/分展示」，再连续调整 | 追加成功，4 次自动保存成功 |
| 7 轮，将统计范围和金额单位分两次确认，再连续调整 | 追加成功，4 次自动保存成功 |

三组各从原始版本开始，检查了金额求和、计数、按日分组、新查询无额外过滤、原查询和列表定义未变。刷新后两项指标各返回 1 行，趋势图返回 30 个日期点，列表页返回 50 行。三组均无页面脚本错误。较早的真实复测也走过点击模型返回的选项再发送的路径。此处的统计口径仅用于验证用户指定的操作，不作为系统默认业务定义。模型可能直接产生方案，也可能追问，不能保证所有模型每次都作出相同决策。

补充验证包括 119 项服务端回归和 Chrome 隔离回归 `assistant-continuation`、`assistant-edit`、`assistant-records`、`workspace-increment`、`assistant-repair`。隔离回归使用脚本模型，覆盖混合文字与选项追问、保存、撤销、重做和刷新。独立 QA 复现了原始选表问题。安全复审检查了未确认筛选、签名选项、跨来源和隐藏内容。独立架构复审指出文字转结构化追问时的上下文丢失和纠正时批次内锚点漂移，两处修复后均已按原路径复验。未知工具在首次调用及格式提醒后均被拒绝。

## 未选表时补充会员统计

从用户列表进入助手，不预选表。先提交「在上方增加会员统计、充值人统计、每日注册人数统计」，再补充「会员充值金额」。原请求号在本机没有可回溯的日志，因此下列结果区分隔离复现与新请求实测。

- 隔离复现发现，模型自行添加时间字段非空条件时，旧校验器询问字段实际值，下一轮只传递目标和选项。修复后可以选择统计非空记录或不按该字段过滤。上轮问题通过会话和来源范围校验后仅用于理解回答。原有筛选依据不能覆盖用户针对空值条件的新否定。
- 真实服务复现过无效的模型步骤、一次请求读取两张表、补充金额时本轮未读取金额字段，以及修改工具参数 JSON 损坏。DeepSeek 调整为原生工具，元数据逐项读取，严格限制一次提交中的操作种类。已授权的纯统计新增可以补查缺少的字段页并重新验证原提案。损坏的修改 JSON 最多请求重新生成一次，不放行不合法的操作。
- 验收中为便于核对，让会员表示所有注册用户，按全部交易和原值统计充值金额，对用户标识去重，按注册日期分组。该范围用于技术测试，未替用户设定正式业务定义。Chrome 使用真实模型和 MySQL 完成多轮澄清、追加三个指标与趋势图、改为柱状图、改回折线图及刷新。核对去重计数、求和和按日分组的实际绑定、原始工作台未变化。重复用户和空值的计数语义另用 SQLite 独立断言。
- 独立 QA 核对了未选表路径。数据库工程角色实现并验证了去重计数。安全与架构复审发现否定答复可能被先前条件覆盖、待处理编辑可能转成独立查询、原生 SDK 校验可能提前阻断查询纠错，已修复并复验。
- 复测还发现模型会同时指定整批置顶和组件插入位置。完整可见且两个位置都指向最前方时按一个位置处理。受限模式、位置冲突及未知锚点仍按原规则拒绝。后续还出现过模型多生成金额趋势和布局校验成功后再次提出操作。补充了追问时的计划数量提示，纯布局交付改为通过校验后直接返回。最后一组真实 Chrome 连续 6 轮，前两轮澄清，第三轮用日常说法确认范围后一次生成，第四、五轮切换图表，第六轮移动金额卡并将三张卡分为等宽三列。核实仅有一张按用户创建日期分组的趋势图，原查询未变。刷新后三张卡各返回 1 行，按日趋势实际返回 200 个日期点，列表页返回 50 行。日期点数受查询上限影响，不代表总天数。
- 本轮服务端专项测试 159 项通过。随后对原生工具与布局修正分批回归，最后一批 63 项通过，不累计重复用例。Chrome 隔离回归覆盖 `workspace-increment`、`assistant-continuation`、`assistant-records`、`assistant-edit`、`assistant-repair`。无选项追问的旧测试需适配带签名的引用，更新后复验通过。静态检查、类型检查、前后端构建及编译产物验证通过。未运行全项目全部用例，未上线。

## 独立复审记录

- 产品与 QA 角色确定原表保留、单次保存和按实际宽度换行的验收条件，独立复现重复读取。AI、后端和前端角色分别实施调度、批量操作与布局。
- 安全复审发现，停滞时可能给出另一个来源的选择链接，按日统计修正还可能增加原始时间维度。现已限定当前读取证据，并核对原始统计维度、筛选和输出绑定。两个原路径复验通过。
- 产品体验复验发现键盘应用后焦点回到页首。修复后，按 Enter 应用布局，保存完成后焦点回到「调整布局」。取消不写入。
- 独立架构审查发现内联宽度和追加宽度操作在修正时行为不一致，且修正可能改变图表类型。现按新增组件最终宽度比较，修正不得修改既有组件或切换图表类型。两种宽度写法均复验成功，变更图表类型被拒绝。单表受限编辑的提示同步说明了允许范围。
- 行详情从表格抽屉打开，不单独占用工作台位置。服务端和布局编辑器共用可见组件的重排规则。移动抽屉、把抽屉用作锚点，或只让最后一个可见组件越过抽屉，均不产生可保存的变更。

## 验收范围

全量服务端测试在第三阶段运行时为 367 项，全部通过。随后新增独立查询目标核对、错误回复纠正用例，并对架构审查修复项定向回归，未把不同批次重复的用例累加。Chrome 共覆盖上文列出的八个场景。静态和产物检查使用 `pnpm lint`、`pnpm typecheck`、`pnpm build:app` 和 `pnpm check:build`。未做正式部署、真实实例写入或所有模型提供商的在线评测。

独立架构复审另行运行 4 份隔离测试，32 项通过，并核对了编辑引擎与网格的可见顺序。复审范围内无遗留阻断问题。

## 修改文件

| 目录 | 新增 | 修改 |
| --- | --- | --- |
| `server/ai/` | `turn-reads.ts` | `service.ts`、`provider.ts`、`evidence.ts`、`evidence-references.ts`、`count-filter-evidence.ts`、`schemas/model-output.ts`、`tools/types.ts`、`tools/describe-dataset.ts`、`tools/list-workspace-capabilities.ts`、`turn-loop.ts`、`candidates.ts`、`draft-validation.ts`、`workspace-edit.ts`、`schemas/workspace-tool-input.ts`、`tools/workspace.ts`、`tools/query-dataset.ts`、`prompts/workspace-prompt.md` |
| `server/datasources/` | 无 | `query-binding.ts`、`query.ts` |
| `server/workspaces/` | `editing/structure.ts`、`editing/insertion.ts` | `editing/operations.ts`、`editing/schemas/operations.ts`、`bindings.ts`、`version-changes.ts` |
| `shared/` | `workspace-layout.ts`、`schemas/workspace-blocks/layout.ts` | `schemas/assistant-turn.ts`、`schemas/workspace-query.ts`、`schemas/workspace-blocks/index.ts`、`schemas/workspace-blocks/table.ts` |
| `src/app/community/workspaces/` | `workspace-grid.ts`、`workspace-layout-editor.tsx` | `use-assistant-context.ts`、`use-workspace-assistant.ts`、`workspaces-page.tsx`、`workspace-preview.tsx`、`runtime/workspace-components.tsx`、`review-workspace-edit.ts` |
| `src/components/workspace-blocks/` | 无 | `shared/query-description.ts` |
| `tests/server/` | 无 | `ai-boundaries.test.ts`、`ai-providers.test.ts`、`assistant-dialogue.test.ts`、`assistant-distinct.test.ts`、`assistant-evidence.test.ts`、`assistant-turn.test.ts`、`workspace-edits.test.ts`、`workspace-toolbox.test.ts` |
| `tests/` | `server/workspace-structure.test.ts`、`workspace-increment.browser.js` | `browser-fixture.ts`、`server/prompt.test.ts`、`server/assistant-repair.test.ts`、`server/assistant-edits.test.ts`、`assistant-repair.browser.js`、`assistant-continuation.browser.js`、`assistant-records.browser.js`、`fixtures/analytics-assistant.ts` |
| `docs/` | 本文 | `README.md`、`architecture/workspace-generation-architecture.md` |

本次没有删除文件、增加依赖或迁移既有数据。使用组件宽度的新工作台需要配套版本的前后端。

## 同一统计的多种展示和连续纠正

### 分阶段独立验收

| 阶段 | 验收证据 |
| --- | --- |
| 1. 自动保存后继续对话 | 独立 QA 在路由过渡中复现首次保存短暂丢失提示，修正后新建和已有工作台均通过。独立安全复验确认旧条件、旧授权及记录不会成为新筛选依据。 |
| 2. 意图规划 | 独立核查规划请求只读、受限入口、撤权和取消。使用真实模型发现正确的新增计划仍可能被下一次模型调用误写为替换。 |
| 3. 图表与查询复用 | 对可确定的图表操作直接编译并通过原有校验。独立复验新增、切换、补回、复制、重复和无效目标。Chrome 中验证撤销、重做、刷新及窄屏。 |
| 4. 位置和绑定 | 服务端验证首尾位置均可复用既有查询。独立安全验收确认未暴露工作台其余部分时仍禁止引用旧查询。 |
| 5. 结果校验 | 独立审查发现共享查询影响无关组件、重复图表、组合任务遗漏、隐藏详情抽屉干扰移动。修复后验证正确方案可保存，错误方案最多纠正一次后澄清。 |
| 6. 真实对话和独立架构复审 | 纠正删除和保留同一目标的矛盾指令、已有图形重复计入需求、仅调宽度冒充修改、部分重复导致遗漏新任务。独立复验已通过。 |

### 真实模型与浏览器

使用真实 DeepSeek 和九头虫的只读查询。原实例以只读方式打开，Chrome 连接临时内存实例。模型只接收允许的需求和结构，自动保存发生在副本中。比较前后版本、组件、查询及页面渲染，未将原始行写入验收记录。

- 第 6 版副本使用原话新增柱状图，接着要求并排、只改柱状图标题、把柱状图移到折线图之前、保留两种展示。前四次各保存一个版本，最后一次未写入。
- 另一份第 6 版副本先切换为柱状图，再说“不要修改，我们是说增加一个”，随后再次要求保留两种展示。第二轮补回缺失折线图，第三轮不重复保存。
- 第 7 版只有柱状图的副本直接补回折线图，保留原图和其他组件。以上三组刷新后都显示两种图形，每图 200 个数据点，沿用同一份按日统计和原有 5 条查询定义。图表仍按各自组件执行读取，200 是本次查询上限。

仅在当前编辑会话保留最近一次保存提示。完整可见的 v2 编辑使用额外的规划步骤，仍可能需要用户澄清同名组件、未限定的全局布局和业务口径。未在线验证其他模型供应商。

### 最终回归

- 全量服务端测试 397 项通过，0 失败、0 跳过。首次运行时两项 OpenAI 隔离测试未响应独立规划调用，更新测试传输和请求次数断言，保留受保护值与越权校验后重新跑完全量。
- 隔离 Chrome 回归 8 组通过，包括 `assistant-columns`、`assistant-continuation`、`assistant-edit`、`assistant-records`、`assistant-repair`、`related-rows`、`workspace-increment`、`workspace-interactions`。这些回归使用脚本模型，真实模型结果单列在上文。
- Oxlint、架构依赖检查、TypeScript、客户端和服务端构建、编译产物验证及 `git diff --check` 通过。没有修改正式工作台、业务记录或执行部署。

### 本轮变更清单

- 新增 `server/ai/prompts/edit-plan.md`、`server/ai/schemas/edit-plan.ts`、`server/ai/view-plan.ts`、`server/ai/edit-result.ts` 和 `tests/server/` 下对应的 `edit-plan.test.ts`、`view-plan.test.ts`、`edit-result.test.ts`。
- 修改 `server/ai/` 下的 `prompt.ts`、`prompts/workspace-prompt.md`、`provider.ts`、`workspace-model.ts`、`service.ts`、`turn-loop.ts`、`candidates.ts`、`draft-validation.ts`、`workspace-edit.ts` 及 `server/workspaces/editing/schemas/operations.ts`。
- 修改 `src/app/community/workspaces/` 下的 `use-assistant-context.ts`、`use-workspace-assistant.ts`、`use-workspace-draft.ts`、`workspaces-page.tsx`。
- 修改 `tests/browser-fixture.ts`、`tests/workspace-increment.browser.js`、`tests/workspace-interactions.browser.js`、`tests/server/workspace-edits.test.ts`、`tests/server/workspace-structure.test.ts`、`tests/server/workspace-toolbox.test.ts`、本文和[架构说明](../architecture/workspace-generation-architecture.md)。

## 追加图表后翻译统计字段

未找到截图原请求的逐步日志，以下诊断来自同场景复现。复现使用九头虫原工作台的历史版本副本、Chrome 和真实 DeepSeek，先增加每日注册人数折线图，再要求统计字段使用中文。修复前，第二轮被归为其他任务，随后尝试批量改五个组件标题并收到 502。当时图表和指标卡缺少独立的显示名。

- 第一阶段为组件、预览和历史记录增加字段显示名。独立安全检查发现历史变更说明可能包含仅用于筛选的标签，改为只记录显示名变更，预览同步剔除已隐藏筛选的专用标签。
- 第二阶段为命名建立受限的工具输入和返回格式。独立复验发现自动修正完成得过早，导致修正后的合法提案被拦截。修改后等待文档校验完成再记录修正成功。另行验证了跨来源同名字段、重试期间撤权、未知引用和重复提交。
- 独立复审发现整体范围与部分 ID 冲突时可能漏改，以及只提交部分显示名时可能丢弃其他已有名称。改为遇到冲突先询问，局部修改按字段合并。回归用例见 [统计字段测试](../../tests/server/statistic-labels.test.ts)。
- 真实浏览器中，两轮对话成功保存到内存副本。三张指标卡、柱状图与折线图均有中文名，图表的坐标说明、悬浮提示、各 200 行数据的表头和刷新恢复通过。扣除显示名后，文档与第二轮前一致。实际点击撤销、重做后，分别与改名前后的文档深比较一致。另在当前版本副本连续测试单图翻译、补全其余统计、重复提交和单改纵轴名称。
- [浏览器回归](../../tests/workspace-increment.browser.js)使用独立 SQLite 和脚本化模型，覆盖增图、改名、自动保存、撤销、重做和刷新。真实验证与脚本化验证分别记录，未覆盖其他模型供应商的实际输出。

本轮先运行服务端全量测试，402 项通过。修正独立复审发现并补充 3 个测试后，重新运行 97 项相关测试，全部通过。Oxlint、架构依赖检查、TypeScript、客户端与服务端构建、产物检查通过。Playwright 的 workspace-increment、assistant-columns、assistant-records 全部通过。QA、安全、代码审查分别独立复现和复验，代码复审还用内存 SQLite 确认连续撤销、重做、改名后清空重做及历史恢复行为。正式工作台版本未变。

### 本轮涉及的文件

- 共享协议在 `shared/schemas/workspace.ts` 及 `workspace-blocks/` 的 `statistic-labels.ts`、`capabilities.ts`、`chart.ts`、`metric.ts`。
- 编辑调度在 `server/ai/` 的 `statistic-labels.ts`、`schemas/statistic-labels.ts`、`schemas/edit-plan.ts`、`turn-loop.ts`、`candidates.ts`、`edit-result.ts`、`draft-validation.ts`、`provider.ts`、`prompt.ts` 和 `prompts/` 下的 `edit-plan.md`、`statistic-labels.md`、`workspace-prompt.md`。
- 保存与历史在 `server/workspaces/` 的 `editing/schemas/operations.ts`、`editing/structure.ts`、`version-changes.ts`、`version-preview.ts`。
- 展示在 `src/components/workspace-blocks/` 的 `chart/chart-block.tsx`、`chart/chart-view.tsx`、`metric/metric-block.tsx`、`shared/query-content.tsx`、`shared/query-description.ts`，以及 `src/app/community/workspaces/` 的 `workspace-preview.tsx`、`review-workspace-edit.ts`。
- 测试涉及 `tests/server/statistic-labels.test.ts`、`tests/browser-fixture.ts` 和 `tests/workspace-increment.browser.js`。文档同步更新本文及[工作台生成架构](../architecture/workspace-generation-architecture.md)。

## 能力驱动编辑的分阶段验收

先验收各阶段，再执行真实多轮和全项目独立审查。已有可见工作台在服务端编译展示计划，创建、单表受限追加和独立查询仍沿用各自的数据权限及提案流程。详见[能力矩阵](../architecture/workspace-generation-architecture.md#能力矩阵与验收基线)。

| 阶段 | 独立验证与处理 |
| --- | --- |
| 1 能力盘点 | 六类组件、查询和边界。测试补齐取消信号及 SQL 正反例后 26 项通过 |
| 2 注册与调用 | 行详情误被当成不存在，分开检查组件存在性与独立布局资格。修复后 40 项通过 |
| 3 语义和格式 | 修复表格与图表对计数、日期金额化的校验差异。39 项通过，另对照 60 组格式。桌面、窄屏和刷新验证通过 |
| 4 执行计划 | 组合操作可一次提交。修复重复移动打乱双图顺序，以及多个目标争用同一位置。56 项通过，另做 28 项安全检查 |
| 5 对话目标 | 14 项通过。旧版本、越权来源、旧工作台和未知 ID 的引用不沿用。Playwright 验证撤销后清除上下文 |
| 6 保存前检查 | 修复展示夹带条件、查询夹带标题、假重绑与遗漏布局。35 项通过，追加验证规划后两次无效回复只会澄清 |
| 7 多轮回归 | 共用[六轮断言](../../tests/fixtures/edit-dialogue.js)。回归脚本改用重做后的版本号。修正移动单张图导致其他被动挪位组件都被记为目标 |
| 8 全项目独立架构审查 | 分别检查前端和共享协议、服务端权限与持久化、模型调度到版本提交。修复并交叉复查下列问题 |

### 真实多轮对话

Chrome 连接本机隔离应用，工作台、授权元数据和模型配置由只读实例加载到内存，调用配置的 DeepSeek 和九头虫真实数据源。仅验证允许的只读查询，不写原工作台。每个保存结果都与前一版对照，日志只保留操作类别和断言，不记录业务行或密钥。

- 取原工作台新增折线图前的版本，连续 8 轮。增加折线、统计字段中文化、改标题、指代刚才的图调半宽、指标原值显示两位小数、置顶并改为整行、重复同一布局、请求饼图。前六轮各保存一次，后两轮不写入。查询不变，坐标、悬浮提示、图表各 200 行明细、指标精度、撤销、重做和刷新通过。
- 从当前用户列表副本连续 6 轮。仅折线改中文、其余统计改中文、重复中文要求、仅改折线纵轴名称、查看用户表结构、单独查询用户总数。独立预览中实际显示计数，关闭预览后原工作台文档及版本未变。
- 追加 4 轮复验。修改工作台标题，沿用用户明细查询新增匹配记录总数卡，将刚新增的卡置顶并设为三分之一行，最后要求统计字段中文化。第一次尝试第二轮出现 502。已经通过校验的提案又被要求继续决策，模型提交了第二份方案。改成完整计划通过校验后直接交付，原话复测四轮各保存一次，查询不变。浏览器显示真实计数，刷新后结果保留。
- 这些结果覆盖本次模型与数据源组合。语义歧义仍可能导致模型选错一个合法计划，结构校验无法证明所有自然语言理解都正确。多系列对比、饼图和局部恢复仍无执行契约。

### 独立审查与复验

QA、服务端安全和前端协议三个独立审查方向覆盖了应用装配、路由与会话、数据源连接和导入、查询编译和隔离、操作授权、模型上下文、编辑器、版本历史、构建与部署。评审者使用隔离环境与内存反例，真实数据验收由主线程执行。

| 发现 | 修复及独立复验 |
| --- | --- |
| 缺少修改目标、修改类型或新增类型时，合法文档仍可能与需求不符 | 规划必须提供组件和修改范围，工作台标题单独声明。缺参纠正一次，仍无效时澄清。不同类型的新增、计数卡条件、夹带修改、共享查询、循环移动均已检查 |
| 组合添加图表和其他组件可能丢失金额单位 | 核对复用查询、坐标、显示名、横轴格式及数值格式。缺少换算、日期或名称的反例均不提交 |
| 纯展示修改错误触发离线数据源检查 | 同一绑定改单位、名称或图形时无需重新取结构。实测改变字段时仍触发复验 |
| 旧版聚合表格格式导致历史无法打开 | 存档读取仅回退冲突格式。历史和当前版本都保留标题、布局和有效格式，新提交仍拒绝冲突设置 |
| 手动菜单允许无效格式，未保存草稿漏报数值或横轴变化 | 菜单按查询限制格式和单位。草稿、历史均可说明精度、单位、时区变化 |
| 数据源请求在等待时会话失效 | 9 个端点在接收请求后和交付前复核。写操作在事务内复核。临时 SQLite 与 CSV 覆盖注销、删除、旧回执、关联验证、发布和清理。未在正式来源上模拟失效 |
| 已接受的编辑因模型再次提交而失败 | 独立验证 operations 和 replace、有无 live、纠正成功与失败、交付前撤权、独立查询等 14 个路径。完整计划在第一份合规候选处结束 |
| 同一组图表既被要求保留又被要求切换，操作顺序可能造成原图丢失 | 按查询和坐标核对目标。7 种冲突组合先澄清，正常新增和正常切换仍可直接完成，独立复验 9/9 |

### 验收证据和局限

- 本轮运行 `pnpm lint`、`pnpm typecheck`、`pnpm build:app`、`pnpm check:build` 和 `git diff --check`。前端和服务端生产构建通过，编译后的服务端实际导入 CSV 并完成计数。依赖边界及静态运行时循环检查覆盖 496 个源码模块。
- 审查期间执行 `node --import tsx --test --test-concurrency=3 tests/server/*.test.ts`，428/428。后续修复按影响范围复跑 93/93，最终图表冲突修复后复跑 36/36。这些集合有重叠，最后一轮未重新运行整个服务端测试集。
- Playwright 隔离回归累计 11 个不同场景通过，模型响应使用测试脚本，与上面的真实模型验收分别统计。场景为 assistant-columns、assistant-continuation、assistant-edit、assistant-records、assistant-repair、assistant-read-actions、workspace-interactions、workspace-count、workspace-card-edit、workspace-increment 和 table-format。列编辑遇到一次测试服务启动超时，复跑通过。卡片刷新改为匹配目标组件，关联读取等待正式版本的响应并核对修订号，避免对仍可见的预览行误判。
- 最后一次独立复审未发现剩余的已确认阻断项。未逐一实测所有模型、数据库类型和可能的自然语言表达。两张图复用同一查询定义时仍按组件请求，数据变化期间不保证两次读取来自同一事务快照。架构扫描中 12 个前端函数仍超过建议行数，属于可维护性提示。

### 本轮改动位置

- `shared/` 的 `recent-edits.ts`、`schemas/assistant-turn.ts`、`schemas/workspace.ts`、`schemas/workspace-blocks/` 下的 `capabilities.ts`、`value-format.ts`、`metric.ts` 和 `chart.ts`。
- `server/ai/` 的 `service.ts`、`view-plan.ts`、`presentation-plan.ts`、`edit-preflight.ts`、`edit-result.ts`、`candidates.ts`、`turn-loop.ts`、`schemas/edit-plan.ts`、`schemas/workspace-tool-input.ts`、`tools/list-workspace-capabilities.ts`、`prompts/edit-plan.md` 和 `prompts/workspace-prompt.md`。
- `server/workspaces/` 的 `bindings.ts`、`version-changes.ts`、`editing/structure.ts`、`editing/schemas/operations.ts`、`schemas/stored-document.ts`。
- `server/routes/index.ts` 与 `server/routes/datasources/` 的 `session.ts`、`create.ts`、`delete.ts`、`schema.ts`、`update-metadata.ts`、`rebind-sqlite.ts`、`create-file-source.ts`、`update-file-source.ts`、`preview-file-import.ts`、`preview-file-relation.ts`。事务检查位于 `server/datasources/service.ts` 和 `files/import-service.ts`。
- `src/app/community/workspaces/` 的 `use-assistant-context.ts`、`use-workspace-assistant.ts`、`review-workspace-edit.ts` 和 `statistic-draft-changes.ts`。
- `src/components/workspace-blocks/` 的 `shared/metric-value.tsx`、`metric/metric-block.tsx`、`chart/chart-view.tsx`、`table/table-header-tools.tsx`、`table/columns/column-settings.tsx` 与 `format-settings.tsx`。将 `table/cells/scalar.ts` 移到 `shared/scalar.ts`，更新 `conditions.ts`、`format-value.ts` 和 `table-value.tsx` 的引用。
- `tests/server/` 的 edit-capabilities、edit-plan、edit-result、presentation-plan、recent-edits、value-format、workspace-structure、workspace-edits、workspace-toolbox、view-plan 和 datasource-session 测试。浏览器侧更新 `tests/browser-fixture.ts`、`tests/fixtures/edit-dialogue.js`、`workspace-increment.browser.js`、`workspace-card-edit.browser.js`、`assistant-read-actions.browser.js` 和 `table-format.browser.js`。文档为本文和[生成架构](../architecture/workspace-generation-architecture.md)。
