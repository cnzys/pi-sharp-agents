# pi-sharp-agents

pi-sharp-agents 是一个 Pi 扩展。它让主模型通过 `Agent` 工具委派独立子任务，并在每次调用中显式选择 agent 类型、精确的 `provider/modelId` 和推理强度。扩展负责校验配置、执行子进程、持久化会话和回收结果，不会静默更换模型或自动升级任务难度。

## 功能

- 支持单个委派，以及一次调用提交多个相互独立的任务并行执行；`subagent_arr` 可混合新建与 resume 任务，也支持纯新建或纯 resume 数组。
- 禁止 subagent 继续委派：子进程代码会排除委派工具，系统提示明确禁止，`Agent` 工具执行层也会拒绝嵌套调用。该限制不是操作系统沙箱，无法阻止拥有 shell 的 agent 主动启动独立 Pi 进程。
- 支持通过稳定的 `agent_id` 恢复已经结束的子会话；resume 只返回本轮新增结果，并沿用创建时的 agent、模型和 thinking 配置。
- 内置 `coder`、`explore`、`reviewer`、`documentalist` 和 `generalist`，并加载用户级和受信任项目级的自定义 agent。
- 直接读取 Pi 当前可用模型和 `/scoped-models` 范围。新建委派候选来自已配置的精确 `model + thinking` 组合中满足运行时可用、scope 与 thinking 支持等硬限制的部分；过滤后可执行已配置组合为空时（空池或非空池全部孤立），才允许符合条件的主 Agent 精确组合回退。目录逐项提供该组合精确可用的 `thinking` 以及来源、label 与模态，不展示 `thinking_supported`；已配置组合还展示模型组合等级和从用户级标签文件 `model-tag.toml` 派生的标签，显示为 `level=M2` 和 `tags=图片识别`。新建任务的 `model` 与 `thinking` 必须从目录的同一条候选记录精确复制，不得从运行时基础模型目录或 `thinking_supported` 自选。
- 为每个 agent 保存提示词、工具、模型和推理强度快照。新建与跨分支克隆时已写入禁止继续委派提示并剔除 5 个委派工具；resume 对早期缺少这些限制的历史快照，先核对快照一致性，再补齐提示与工具限制并写回 `prompt.md` 与 `record.json`，模型、thinking、agent 类型、`AgentRecord.label` 和历史 run 均不改。父会话分支恢复历史 agent 时复制子会话，避免并发写入同一文件。
- 每个 `run.output` 非空的 run 将完整纯文本输出原子写入 `record.sessionDir/runs/run-<runIndex>-output.md`，内容未变化时跳过重写；`record.json` 的 `runs[i]` 只保存指向该文件的 `outputPath`，不重复存 `output` 全文。扩展加载记录时自动从 `outputPath` 读取正文并还原到内存的 `run.output`，文件缺失时按空字符串处理；旧版含 `output` 字段的记录仍可读取，并在下次保存时转为只存引用，记录 `version` 保持为 1。`Agent` 工具返回头部以 `output_file` 给出该 `.md` 文件的绝对路径，便于直接用 `read` 读取完整方案；返回正文超过 50KB 而截断时，正文与截断提示都指向该全文文件。
- 使用会话级并发池，支持排队、取消、超时、部分失败和每任务输出限制。
- 在 `Agent` 工具行中显示状态、模型与推理强度、执行时间、输出速度、缓存比例和上下文占用；展开视图保留 prompt、工具活动、输出和诊断。从未点击过任何行时，展开仍显示全部 run 的详情（兼容 `ctrl+o` 全局展开）；点击摘要行可选中该 subagent，展开时顶部保留全部 run 摘要行（选中行高亮），下方只显示选中 run 的详情；展开态点击另一行切换选中并保持展开，点击已选中行或详情/提示区折叠整个结果；摘要列表下方始终显示 dim 提示 `click a row to view its details · <展开键位> to expand`（无键位信息时只显示前半句）。行级选择依赖 Pi 的鼠标事件，仅 Pi fullscreen（默认）模式可用；regular 模式不支持鼠标点击，因此也没有行级选择。行级选择只支持鼠标点击，不支持键盘上下选择。
- 内置按模型提示词校准（模型校准），默认在主 Agent 和子 Agent 同时生效，无需单独安装校准包或配置白名单；通过 `<agentDir>/sharp-agents/calibrate/*.toml` 的 `common`、`main`、`subagent` 三键分别注入共有、仅主 Agent、仅子 Agent 的提示词片段。
- 提供 `run_service` 服务运行工具，在受信任项目中启动、查询、读取尾部和停止开发测试服务；主 Agent 与全部 subagent 共用主会话的服务管理器，服务不随 subagent 结束而清理。
- 提供 `/serv` 交互式服务 overlay，并在原生 Pi TUI 底部通过标准 extension status 显示 `N serv`；`N` 只统计 `running` 服务，没有运行中服务时显示 `0 serv`。
- 提供 `/scoped-agents` 和 `/agents` 命令，并包含 `sharp-log-exploration` 日志探索 skill、`sharp-write-model-pool` 模型池配置 skill、`sharp-write-model-calibrate` 模型校准配置 skill，以及 `sharp-help` 当前扩展使用帮助 skill。
- 子进程默认禁用第三方和自动发现的扩展，Pi 1.10.0 的四个内置扩展与内置模型校准入口始终自动加载；可通过用户级 `[subagent].extensions` 白名单按需补充本地路径或包源。新建和 resume 都使用当前白名单，修改后执行 `/reload` 才会影响后续任务。
- 自定义 provider、`pi-rewind` 等第三方扩展不会默认继承（内置模型校准除外，它默认在主、子进程加载）；模型、provider 或工具依赖扩展时，必须显式加入白名单。

本扩展不提供后台委派、运行中 steer、直接聊天、`SubagentWorkflow`、worktree 隔离或常驻底部运行时面板。服务 UI 使用按需打开的 `/serv` overlay，底部仅显示 `N serv` 状态。

## 默认委派工作流

修改任务按条件 Explore → `coder`/`documentalist` Worker →（需要时）`reviewer` → 主 Agent 交付执行报告执行。主 Agent 不亲自写源码或文档；只读任务不创建 Worker，也不追加 Reviewer。

先判断是否需要 Explore。需求模糊、矛盾、边界或验收不清，存在需用户拍板的取舍，跨模块或涉及多子任务契约耦合、架构选型、根因不明的故障，或者用户明确要求先做 Explore/完整方案时，必须先委派 `explore`。只有用户已给出精确目标文件（或极小且明确封闭的文件集合）、明确行为/修改内容和可检验的验收标准，且不涉及跨模块协调、架构选型、根因不明、需求歧义/冲突或关键取舍，用户也未明确要求先做 Explore/方案时，才可跳过 Explore，直接把局部任务契约派给对应 Worker。

Explore 阶段：`explore` 只读分析需求与项目现状并设计执行方案。遇到需求不明确、模糊、冲突或关键取舍时，`explore` 把问题清单作为本轮结果返回并请求“替我询问用户”；主 Agent 代为向用户询问（有 `ask_user_question` 工具时优先使用结构化提问），不自行替用户做需求决策，拿到答复后 resume 原 `explore`（提供本轮新 `label`、真实 `resume` 即原 `agent_id` 和含用户答复的自包含 `prompt`），可多轮反复直到形成明确的最终执行方案。问题清单与执行方案都不是给用户的最终答复：前者供主 Agent 代 Explore 向用户询问，后者用于派发 Worker。主 Agent 不亲自制定方案替代 `explore`。

Worker 阶段：“Worker”是 `coder`、`documentalist` 等工作 subagent 的统称，不是 `agent_type`，调用 `Agent` 工具时 `agent_type` 必须填写精确的 `coder`、`documentalist` 等已启用类型（严禁传 `agent_type="Worker"`）。直接局部路径也由主 Agent 把用户原始目标、已确认决策、精确文件、明确行为、验收标准和验证要求写成自包含任务契约。Explore 设计与主 Agent 派发 Worker 时，都尽可能把大任务拆成多个独立小任务，但不要为了拆分而拆分：子任务须职责与文件边界清晰、无共享可变状态、无同批文件冲突、无前后输出依赖。彼此独立的子任务放在同一 `subagent_arr` 并行派发；有依赖或会修改同一文件的子任务分批串行执行。

Reviewer 与交付阶段：是否委派 `reviewer` 按以下三分支判断：

- **必须委派**：跨模块改动、行为影响较大、需求模糊、权限或安全相关，或 Worker 自检不足以覆盖风险时，必须委派 `reviewer` 审核，并在 `reviewer` 明确“审核通过”后交付。
- **无需委派**：低风险、边界明确的局部修改，Worker 自检充分并在交接中说明修改内容、验证命令与结果后，可直接交付，不强制委派 `reviewer`。
- **主 Agent 自行判断**：介于上述两者之间时，由主 Agent 判断是否需要独立检查；需要就委派 `reviewer`，不需要就跳过。

主 Agent 不增加一道实质检查：认为需要独立检查时委派 `reviewer`；决定不委派时，相信 Worker 自检与交接报告并交付，不亲自检查实际 diff 或独立复核。

本次决定需要 Reviewer 时，首次审核新建 `reviewer` 并单独成批调用（一次 Agent 的 subagent_arr 只含这 1 个首次审核任务，不与其他任务或其他首次审核 reviewer 混批）；本次决定需要 Reviewer 时，首次审核依据分两种：Explore 路径的首次 reviewer 审核在 prompt 中附上 Explore 最终方案原文文件的绝对路径（取自 Explore 定稿轮工具返回头部的真实 `output_file`）、关键验收摘要、改动范围与已有验证结果；Reviewer 必须先用 `read` 读全文件再审，方案残缺、截断或无法完整读取时不得审核通过。直接局部路径不伪造 Explore `output_file`，也不专门写一个假方案 `.md` 凑路径，而是在首次 reviewer 的自包含 prompt 中写明 `【审核依据类型】直接局部任务契约`、用户原始目标与已确认决策、精确目标文件、明确行为/修改内容、验收标准、改动范围与验证结果；关键信息缺失或互相矛盾时，Reviewer 将受影响项列为信息缺口并审核不通过。内置 `resources/agents/reviewer.md` 已同步支持这两种审核依据；需要 Reviewer 时，直接局部路径首次审核仍新建 Reviewer，避免旧 Reviewer 快照只接受 Explore 文件。

本次需要 Reviewer 时，`reviewer` 不通过或列出待修复问题时，主 Agent 按问题归属 resume 原 Worker（附具体问题、对应方案或任务契约与验收标准，让其修复并重新自检），再 resume 原 `reviewer`（附修复说明与新验证结果）复审；多个互不冲突的原 Worker 可同批 resume，但同批不得重复 resume 同一 `agent_id`。本次需要 Reviewer 时，只有 Reviewer 明确给出“审核通过”结论后，主 Agent 才向用户交付任务执行报告（包含完成内容、改动摘要、验证与评审结论、遗留问题等）；未委派 Reviewer 时，主 Agent 直接以 Worker 自检与交接报告交付，不亲自检查实际 diff 或独立复核。主 Agent 不亲自修复，也不另建 agent 取代仍可 resume 的原 Worker 或原 `reviewer`。

纯读取、检索、解释、日志统计和只读调研请求只进行只读委派并由主 Agent 汇总回答，不创建 Worker 或实现 agent，也不追加 `reviewer`；`explore` 对纯事实检索、代码定位和日志任务直接返回可核验事实，不强行输出执行方案或发起需求追问。`explore` 承接代码库、日志、本地资料探索与需要时的修改方案分析，当前工具以注入目录中的 `tools=` 和生效 agent 定义为准（内置默认是 `read, grep, find, ls, run_service`）。外部资料调研也必须委派，按各类型当前实际 `tools=` 与能力选路交给具备相应工具的专业 agent（内置默认 `explore` 无外部检索工具时交给具备工具的 agent），没有合适专业类型时才使用 `generalist`；不由主 Agent 亲自无边界调研；修改任务涉及外部资料时，额外调研不能取代条件 Explore 的需求与方案职责。`reviewer` 统一审核代码、文档和混合改动；文档评审覆盖事实准确性、引用或依据、术语一致性、跨文档一致性及目标偏差。

`SKILL.md`、`.doc/` 下的 Markdown 文档、`README.md`，以及其他以文档内容为交付物的撰写、修改、重构或审校任务，都必须委派 `documentalist`。文件位于代码仓库、含有 frontmatter 或代码示例，不改变其文档任务性质。`coder` 只负责源代码、测试和运行配置；混合任务拆分给 `coder` 与 `documentalist`，纯文档任务不创建 `coder`。只读文档审校仍使用 `documentalist`，但没有文件修改时不进入修改和评审环节。

同一独立任务的后续零碎探索、同角色改动和复审，优先 resume 对应的原 subagent，以保留独立上下文；全新独立任务或失败处理规则要求新建时才新建相应 subagent。resume 不可用或必须更换配置时，按失败处理规则新建并传递旧任务的 handoff。

同一轮已经确定且彼此独立的 create/resume 任务，应尽可能收集到同一个 `subagent_arr`，只调用一次 `Agent`，让界面把该批任务显示为一棵多节点树。不要按角色或模型组合拆成多次单任务调用；存在结果依赖、需要串行返工或需要对同一 agent 连续 resume 时，按依赖顺序分次调用。需要 Reviewer 时，首次审核单独成批调用，是上述同轮合并为一次 subagent_arr 调用的例外。

## 子代理实现方式

Pi 子代理有两种可选实现：通过 SDK 在同一 Node/Bun 进程内创建多个独立会话，或为每次委派启动独立 Pi 子进程。官方 SDK 适合进程内 Node/Bun 集成，RPC 适合子进程隔离、跨语言以及 IDE 或自定义客户端；官方 `examples/extensions/subagent/` 示例采用独立 Pi 子进程。

| 维度     | 进程内独立会话                                                                                                         | 独立 Pi 子进程                                                                                                               |
| -------- | ---------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| 进程边界 | 与宿主共享 Node/Bun 进程，会话上下文独立                                                                               | 每次委派创建独立操作系统进程                                                                                                 |
| 启动成本 | 无需重复启动进程，通常较低                                                                                             | 需要启动 Pi 并加载运行时和扩展，成本较高                                                                                     |
| 扩展加载 | 由宿主通过 SDK `ResourceLoader` 配置；以 pi-subagents 0.91.0 为例，前台子代理在父进程内运行且不加载 ambient extensions | 由父进程显式启动；pi-sharp-agents 先传 `--no-extensions`，再用 `-e` 加载内置扩展和用户白名单，不继承自动发现的第三方扩展     |
| 隔离性   | 会话相互独立，但共享进程内存和运行时                                                                                   | 进程边界隔离更彻底                                                                                                           |
| 通信方式 | 直接调用 TypeScript 方法并订阅事件                                                                                     | 一次性 JSON mode：stdin 写入普通 prompt 文本，stdout 输出 JSONL 事件；长驻 RPC：stdin/stdout 双向传输 JSONL 命令、响应和事件 |
| 适用场景 | Node/Bun 进程内紧密集成、低启动开销                                                                                    | 进程隔离、跨语言、IDE 或自定义客户端                                                                                         |

当前 pi-sharp-agents 选择独立 Pi 子进程。`src/process-executor.ts` 通过 `nodeSpawn` 启动 Pi，参数包含 `--mode json -p`，将普通 prompt 文本写入 stdin，并从 stdout 解析 JSONL 事件。子进程先通过 `--no-extensions` 禁用发现、配置和内置扩展，再显式用 `-e` 加载保留的内置扩展、内置模型校准入口及 `[subagent].extensions` 白名单。每个 agent 使用独立会话存储；普通 resume 复用该 agent 的 session ID 和会话文件，跨父会话 fork/clone 恢复时才创建新会话文件。这里的“前台”仅表示 `Agent` 工具等待子进程完成并返回结果，不表示进程内会话。

该方案的优点是隔离彻底，并接近官方 subagent 示例；缺点是每次启动进程和加载扩展都有额外成本。独立子进程不是唯一官方推荐方式：进程内 Node/Bun 集成优先使用 SDK；一次性子进程可采用 JSON mode 获取结构化事件流，长驻 RPC 则用于双向控制及跨语言集成。

## 环境与安装

需要 Node.js 22.19 或更高版本，以及与扩展 API 兼容的 Pi。当前开发和测试基线是 Pi 1.10.0。

从本地目录安装：

```bash
pi install .
```

开发时可以直接加载入口：

```bash
pi -e ./src/index.ts
```

直接 `pi -e ./src/index.ts` 不会自动加载包清单 `pi.extensions` 中的第二个入口。若要在开发主进程同时联调内置模型校准，追加加载校准入口（子进程的校准 `-e` 始终由扩展自动带上，不受影响）：

```bash
pi -e ./src/index.ts -e ./src/calibrate-extension.ts
```

`Agent` 工具名与 pi-subagents 冲突。本扩展以替换 pi-subagents 为目标，不要同时启用两者；安装后可以通过 `pi config` 禁用另一个扩展。

## 开发服务运行

`run_service` 用于软件开发场景的长驻服务，例如 Web 前端、API 或本地依赖服务，不是通用后台任务工具。主 Agent 和全部 subagent（含 `explore`、`documentalist`）都可调用；请求统一由主会话执行，服务归主会话所有，subagent 完成、失败、超时或中止不影响服务。

启动前先读取项目根目录的 `.pi/run-services.toml`，再把 `command`、`cwd` 和实际需要的 `env`、`port` 传给 `start`。仓库中的该 TOML 是最小示例，只声明 `command`/`cwd`，`env`/`port` 可按需补充；文件只供 Agent 阅读，runtime 不会自动加载。以下示例假定项目 `package.json` 的 `dev` 脚本启动 Web 服务，并补充 `env`/`port`：

```json
{
  "action": "start",
  "service": "web",
  "command": ["npm", "run", "dev"],
  "cwd": ".",
  "env": { "NODE_ENV": "development" },
  "port": 5173
}
```

使用 `status` 查询、`logs` 读取日志尾部、`stop` 停止、`list` 列出当前会话服务。同一活动服务的 launch spec 相同则幂等返回，不同则返回 `service_conflict`，不会自动替换。工具的 `logs` 只读尾部，不提供实时流；`/serv` 日志视图每秒重新读取尾部，也不是实时流或持续推送。

在交互式 TUI 中执行 `/serv` 打开 overlay。列表展示服务名、状态、PID、端口和时长，选中服务的详情展示任务 ID 与 stdout/stderr 日志路径；窄屏会按宽度隐藏部分列或详情。使用 `↑↓` 选择、`r` 刷新、`l` 查看日志、`s` 停止、`q`/`Esc` 关闭；日志视图中 `Esc` 返回列表。overlay 每秒刷新一次，subagent 发起的服务操作最多在 1 秒后反映到状态和列表。

原生 Pi TUI 底部通过标准 extension status 显示 `N serv`，`N` 只统计状态为 `running` 的服务，包括 `0 serv`。安装 `pi-statusline` 时，`run-services` 状态项显示在主状态行的 `rewind` 之后；未安装时仍显示在原生 Pi TUI。该显示不引入基于文件或环境变量的 provider 协议，subagent 服务请求仍通过现有本地 HTTP runtime 转发。

仅受信任项目可以启动服务，`cwd` 经 realpath 校验，必须留在项目根目录内。运行态位于 `.tmp/run-services/<sessionId>/<service>/<taskId>/`；`meta.json` 持久化完整 `command` 数组、POSIX `processGroupId` 和可选 `error`，环境变量仍只保存 `envKeys`。`quit`、`new`、`resume`、`fork`、`reload` 会自动 `stopAll`，工具不自动重启服务。`stopAll` 默认等待 3000 ms，外层 `session_shutdown` 总预算为 4000 ms，两者并行而非累加。Pi 崩溃或强杀不保证自动清理，需按使用说明核对 `meta.json` 与实际命令行后手工恢复。

工具失败时，模型可见文本明确包含 `code` 和 `message`；`logs` 失败不会显示 `（无输出）`，只有成功读取且日志为空时才显示。`reviewer` 和 `documentalist` 可用 `run_service` 运行与当前任务直接相关的开发/测试服务，但仍遵守只读评审和文档文件边界。

完整参数、生命周期与 Windows/POSIX 恢复步骤见 [run_service 使用说明](.pi/README-run-services.md)；也可通过 `/skill:sharp-help` 查询随包参考 [run_service 服务运行参考](skills/sharp-help/references/run-services.md)。

## 已适配扩展

以下是本扩展与可选第三方扩展的适配情况，以下扩展均不是随包依赖。

- **npm:pi-rewind（本机验证版本 0.5.1）**
  - `src/constants.ts` 定义 `PI_REWIND_DISABLED`；`src/process-executor.ts` 为子进程注入 `PI_REWIND_DISABLED=1`，并在 `--no-extensions` 之后用 `-e` 显式加载内置扩展及白名单扩展。
  - `test/process-executor.test.ts` 覆盖环境变量注入和白名单转 `-e` 参数。检查点协调详见下一节。
- **npm:pi-tidy（本机验证版本 0.14.2）**
  - 仓库没有专用集成代码或依赖，适配主要依赖标准 Pi 工具渲染协议：`src/tool.ts` 通过 `renderCall`/`renderResult` 接入 `src/renderer.ts`。
  - `src/renderer.ts` 输出单行摘要和树形任务列表，保留模型 ID 内部斜杠，并使用每 80ms 推进一次、结束后清理的 braille spinner；除摘要/树形列表与 braille spinner 外，新增 `AgentResultComponent` 处理行级鼠标选择，选择状态 `selectedRunIndex` 存于每工具行独立的 `AgentRendererState`（`undefined` 为全部模式，展开显示全部 run；点击后为单行模式，仅显示选中 run）；`test/renderer.test.ts` 覆盖摘要格式、窄屏截断、spinner 推进与清理，以及行点击、全部/单行模式切换、折叠、越界 clamp、宽度截断与提示行。
  - 仓库外的用户级 `settings.json` 可通过 `tidy.alwaysShowTools` 包含 `edit`、`write`、`Agent`，在折叠工具组时保留 Agent 工具框。这是用户手动配置，不随 npm 包分发，也不是本项目自动安装或写入的默认配置。
- **npm:pi-statusline**
  - `src/index.ts` 通过标准 `ctx.ui.setStatus()` 发布 `run-services` 状态项，`src/run-service-ui.ts` 的 overlay 不依赖该扩展。
  - 安装 `pi-statusline` 时，`run-services` 显示在主状态行的 `rewind` 之后；未安装时，`N serv` 仍由原生 Pi TUI 底部显示。

## 代码检查点与 pi-rewind

`pi-rewind` 保存的是代码文件检查点，不是对话检查点。主 Agent 每轮结束时会为该轮涉及的文件改动创建检查点，因此回退粒度通常是一轮委派或一轮主 Agent 操作，而不是每次子代理工具调用。

当前 `pi-rewind` 只将 `write`、`edit` 和 `bash` 识别为修改文件的工具，不将 `Agent` 识别为修改工具。因此，如果主 Agent 某一轮只调用了子代理，轮末不会生成新的检查点；回退会使用更早的主会话检查点，粒度更粗，也可能同时回退该检查点之后的其他改动。如果同一轮主 Agent 还执行了 `write`、`edit` 或 `bash`，轮末检查点会包含子代理完成后的最终文件状态。

当子进程中的 `pi-rewind` 识别 `PI_REWIND_DISABLED=1` 时，子 Agent 不会创建自己的检查点。`pi-rewind` 属于第三方扩展，默认不会在子进程加载；如需加载，必须显式加入 `[subagent].extensions`。即使加入白名单，子进程启动时仍会设置 `PI_REWIND_DISABLED=1`，用于提示兼容的 `pi-rewind` 实现不要在子代理会话中创建检查点，避免共享仓库中的检查点不断累积，也避免每次主会话启动加载大量无关检查点。对话历史和子会话恢复记录仍由本扩展独立保存，不受该设置影响。

`PI_REWIND_DISABLED=1` 只是本扩展注入的环境变量，不会修改 `pi-rewind` 自身的行为。只有识别该变量的版本或自定义实现才会据此禁用检查点；如果白名单中的 `pi-rewind` 忽略该变量，子代理仍可能创建检查点。

## 配置

用户级配置位于 `getAgentDir()/sharp-agents/`。扩展沿用这里的 `config.toml`，不新增 `settings.toml`：

```text
config.toml
model_pool.toml
model-tag.toml
```

受信任项目可以在 `.pi/sharp-agents/` 中提供 `config.toml` 和 `model_pool.toml`。项目级 `config.toml` 可以覆盖执行参数，但不能包含 `scoped_agents`、`subagent` 或 `model_pool` 表。项目级模型池配置按完整表键（等于派生 label）合并用户级条目：仅当相同 label 的 `model` 与 `thinking` 都相同时，才用项目条目整体覆盖同 label 的用户条目；相同 label 对应不同 `model + thinking`（如不同 provider 派生同名 label）会合并报错，不会覆盖或静默改名。合并后再次校验 label 和规范化 `model + thinking` 唯一性。`model-tag.toml` 只位于用户级目录，不支持项目级覆盖。`config.toml` 的 `[model_pool]` 模型排除配置只供配置 skill 过滤构建候选；`model-tag.toml` 标签文件同时供配置 skill 和扩展运行时读取。

从示例开始：

```bash
mkdir -p ~/.pi/agent/sharp-agents
cp examples/config.toml ~/.pi/agent/sharp-agents/config.toml
cp examples/model_pool.toml ~/.pi/agent/sharp-agents/model_pool.toml
cp examples/model-tag.toml ~/.pi/agent/sharp-agents/model-tag.toml
```

`config.toml` 的默认值如下：

| 字段                               | 类型     | 默认值   | 约束                                                                                                                              |
| ---------------------------------- | -------- | -------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `version`                          | integer  | `1`      | 通用配置保持 v1 契约，只接受 `1`                                                                                                  |
| `execution.max_tasks_per_call`     | integer  | `8`      | `1..8`                                                                                                                            |
| `execution.max_concurrency`        | integer  | `4`      | `1..8`，所有 `Agent` 调用共享上限                                                                                                 |
| `execution.task_timeout_sec`       | integer  | `900`    | `1..86400`                                                                                                                        |
| `execution.agent_scope`            | string   | `"user"` | `"user"`、`"project"`、`"both"`                                                                                                   |
| `execution.confirm_project_agents` | boolean  | `true`   | 运行项目级 agent 前请求确认                                                                                                       |
| `scoped_agents.enabled`            | string[] | 未设置   | 省略表示全部启用；空数组表示全部禁用；只能出现在用户级文件                                                                        |
| `subagent.extensions`              | string[] | `[]`     | 仅用户级；支持 npm、git、HTTPS、`file://` 本地文件 URL 和本地路径，配置加载时拒绝其他协议、SCP `git@host:` 写法及 `builtin:` 条目 |
| `model_pool.excluded_models`       | string[] | `[]`     | 仅用户级；对完整 `provider/modelId` 精确匹配；仅供配置 skill 排除候选，项目级出现 `[model_pool]` 报错                             |
| `model_pool.excluded_prefixes`     | string[] | `[]`     | 仅用户级；对完整 `provider/modelId` 使用 `startsWith` 前缀匹配；字段类型错误或非法值使 `loadConfiguration` 失败                   |

### 内置模型校准

模型校准已内置在 pi-sharp-agents 中，默认在主 Agent 和子 Agent 都生效，不需要单独安装 `pi-model-calibrate`，也不需要把校准入口写入 `[subagent].extensions` 白名单。

- **加载方式**：主进程通过 `package.json` `pi.extensions`（`["./src/index.ts", "./src/calibrate-extension.ts"]`）加载校准入口 `src/calibrate-extension.ts`；子进程在 `--no-extensions` 之后，由 `src/process-executor.ts` 自动追加 `-e <calibrate-extension.ts 绝对路径>`，顺序在 4 个内置扩展之后、用户 `[subagent].extensions` 白名单之前，并通过 `Set` 去重。
- **轻量无冲突**：校准入口是独立轻量文件，只注册 `session_start`（创建校准目录）和 `before_agent_start`（写入 `model_calibrate` section），不注册 `Agent` 工具或 `/agents`、`/scoped-agents` 命令，不存在委派工具冲突。`src/index.ts` 在 `PI_SHARP_AGENTS_SUBAGENT === "1"` 时的早退逻辑不变。

校准文件路径为 `<agentDir>/sharp-agents/calibrate/<编码后的 model.id>.toml`，只使用 `model.id`（不含 provider）。编码规则：大写字母（`A-Z`）与 `*` 编码为 `%XX` 大写十六进制；若文件名匹配 Windows 保留名（如 `con`、`com1` 等）则其首字符同样编码；其余字符使用 `encodeURIComponent`。例如 `k3.1-pro` → `k3.1-pro.toml`、`Foo` → `%46oo.toml`、`vendor/Model:A` → `vendor%2F%4Dodel%3A%41.toml`。

主/子判别仅看 `process.env.PI_SHARP_AGENTS_SUBAGENT === "1"`。主 Agent 注入 `common` + `main`，子 Agent 注入 `common` + `subagent`：各值先 trim，非空部分用 `\n\n` 拼接后写入系统提示词 `model_calibrate` section；拼接结果为空或文件不存在时删除该 section。

TOML 顶层仅允许以下三个可选 string 键：

| 键         | 类型   | 必填 | 默认值       | 约束与注入范围                                                               |
| ---------- | ------ | ---- | ------------ | ---------------------------------------------------------------------------- |
| `common`   | string | 否   | 未设置（空） | 主、子 Agent 共有；推荐使用 `'''` 多行字面串，串内不可含连续三个单引号 `'''` |
| `main`     | string | 否   | 未设置（空） | 仅主 Agent 注入；约束同上                                                    |
| `subagent` | string | 否   | 未设置（空） | 仅子 Agent 注入；约束同上                                                    |

完整示例（`'''` 后的首个换行不计入内容，内部缩进原样保留）：

```toml
common = '''
通用回复要求：结论前置，引用代码时给出文件路径。
'''

main = '''
主 Agent 额外要求：派发子任务前确认文件边界互不重叠。
'''

subagent = '''
子 Agent 额外要求：只修改任务明确分配的文件，完成后列出未验证事项。
'''
```

每次运行前都会重新读取校准文件，修改保存后下一次运行即生效，免 `/reload`。若 TOML 语法错误、出现未知顶层键、值不是 string（或根不是 table），扩展会报错（UI notify 或 stderr）并删除 `model_calibrate` section、跳过本次校准，不中断 Agent 运行。

旧 `<agentDir>/model-calibrate/*.md` 不再读取，旧目录仅作历史备份；不再需要单独安装 `pi-model-calibrate`。如需让助手帮你创建或修改这些 TOML 三键，可调用 `sharp-write-model-calibrate` skill（允许模型自动加载，也可显式执行 `/skill:sharp-write-model-calibrate`）。

### 子进程扩展白名单

`[subagent].extensions` 可省略，默认是空数组。它只从用户级 `getAgentDir()/sharp-agents/config.toml` 读取，不新增 `settings.toml`。项目级 `.pi/sharp-agents/config.toml` 只要出现 `[subagent]` 表，即使表为空，也会使配置加载失败，避免项目扩大子进程的扩展权限。

默认情况下，子进程通过 `--no-extensions` 禁用发现、配置和内置扩展，再显式用 `-e` 加载 Pi 1.10.0 的四个内置扩展：`builtin:llama.cpp`、`builtin:codemode`、`builtin:tool-search`、`builtin:mcp`。它们始终自动加载，无需写入白名单；`builtin:` 条目会被拒绝。四个内置扩展之后还会自动用 `-e` 加载内置模型校准入口 `src/calibrate-extension.ts`（绝对路径），同样无需写入白名单。

白名单项支持以下来源：

| 形式                   | 示例                                                                        | 说明                                                                                                        |
| ---------------------- | --------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| npm 包源               | `npm:@scope/pi-tools@1.0.0`                                                 | 按 Pi 包源规则安装或加载                                                                                    |
| git 仓库源             | `git:github.com/example/pi-tools@v1`                                        | 按 Pi 包源规则获取                                                                                          |
| HTTPS 源               | `https://github.com/example/pi-tools`                                       | 按 Pi 扩展源规则处理                                                                                        |
| `file://` 本地文件 URL | `file:///absolute/path/to/extension.ts`（或 `file:///C:/absolute/path.ts`） | 必须以小写 `file://` 开头且指向绝对路径，支持 `file://localhost/`；转为本地绝对路径后与其他本地路径一起去重 |
| 本地路径               | `./extensions/local.ts`、`~/extensions/local.ts`                            | 相对路径以 `config.toml` 所在目录为 base；`~` 路径扩展到用户 home                                           |

示例：

```toml
[subagent]
extensions = [
  "npm:pi-rewind",
  "git:github.com/example/pi-tools@v1",
  "https://github.com/example/pi-tools",
  "file:///absolute/path/to/extension.ts",
  "./extensions/local.ts",
  "~/extensions/custom.ts",
]
```

每个白名单字符串必须已 trim，解析时去重；空字符串、仅空白、首尾空白、含换行或 NUL 的项都会使配置校验失败。白名单支持 `npm:`、`git:`、`https://`（必须精确小写 `https://` 开头）、`file://` 本地文件 URL 和本地路径 5 类来源：`file://` 来源必须以小写 `file://` 开头且能转换为绝对本地路径，经 `fileURLToPath` 转为本地绝对路径（支持 `file://localhost/` 和 `%20` 等编码解码）后，与 `./`、`~/`、绝对路径及 Windows `C:\`、`C:/` 盘符路径按最终解析出的路径字符串一起规范化去重（保留首次出现顺序，不做 realpath，不要求文件在磁盘存在）；本地相对路径以用户 `config.toml` 所在目录为 base，`~` 展开为主目录。`builtin:` 条目仍最先专属拒绝，因为四个内置扩展始终自动加载，不通过白名单配置。其他 URI scheme（如 `http:`/`http://`、`ssh:`、`github:`）、大小写或拼写变体（如 `HTTPS://`、`NPM:foo`、缺 `//` 的 `https:github.com/...`、单斜杠 `https:/...`、缺冒号的 `https//...`/`http//...`）、SCP 简写 `git@github.com:org/repo.git`/`git@host:path` 以及非 `file://` 或畸形的 `file:` URL（如 `file:./relative.ts`、`file:/single.ts`、带端口的 `file://localhost:99/x`、非法百分号编码 `file://%zz`、编码斜杠 `%2F`）都在配置加载时拒绝。裸相对路径含 `:`（如 `foo:bar.ts`）会被当作 scheme 拒绝，含 `@` 也可能产生 SCP 歧义；用 `./` 或 `dir/` 前缀规避（如 `./foo:bar.ts`、`dir/foo:bar.ts`、`./a@b:c.ts`）。上述条目错误在配置加载阶段使整份配置原子失败：`snapshot` 不生成，新建与 resume 在 `execute` 前直接返回 `configuration_error`，不会启动子进程。修改文件后，先等待所有排队和运行中的任务结束，再执行 `/reload`。新名单影响后续新建和 resume，不会冻结到旧 agent record；删除扩展后，resume 可能因原 provider 或工具不可用而失败。

未配置白名单时，自定义 provider、`pi-rewind` 等第三方扩展不会在子进程加载（内置模型校准除外，它默认在主、子进程加载）。如果模型、provider 或工具依赖某个扩展，必须显式加入白名单。内置 MCP 扩展仍会加载；子进程 `--exclude-tools` 只排除 `Agent`、`subagent`、`SubagentWorkflow`、`steer_subagent`、`send_subagent_message` 5 个继续委派工具，不再全局排除 `mcp__*`。MCP 工具是否注册、激活声明与可调用，由服务器 `exposure`、agent `tools` 列表（是否点名 MCP 工具、`codemode`、`tool_search`）及 Pi 规则决定。内置 `explore`、`coder`、`reviewer`、`documentalist` 的默认 `tools` 不含 MCP 工具、`codemode`、`tool_search`，因此默认配置下 MCP 工具不激活、不向模型暴露，也不能经 `codemode` 或 `tool_search` 间接调用（内部注册表中仍可能保留这些工具记录）。省略 `tools` 的 `generalist` 或显式加入相关工具的自定义 agent，可按 exposure 规则使用 MCP。`pi-rewind` 即使显式加入白名单，子进程仍会注入 `PI_REWIND_DISABLED=1` 信号；源码只保证注入，实际是否禁用检查点取决于 `pi-rewind` 是否识别该变量。

子进程不做 skill 或 context 文件隔离：子进程未传 `--no-skills` 或 `--no-context-files`，`--no-extensions` 只过滤扩展路径，不影响 skills 与 context 文件。用户级 skills、包通过 `pi.skills` 声明的 skills（含 `-e` 包源附带的 skills），以及符合 Pi 项目信任规则的项目级 skills 仍按 Pi 规则加载；`AGENTS.override.md`、`AGENTS.md`、`CLAUDE.md` 等 context 文件也按 Pi 规则从 agentDir 与 cwd 向上的祖先目录加载（context 加载不额外检查项目信任）。skill 是指令引导而非权限沙箱，不授予也不收回工具权限；不希望子代理使用某工具时应在 agent 的 `tools` 中限制，完整规则见 sharp-help（`skills/sharp-help/references/configuration.md`）。

该行为以 Pi 1.10.0 为基线。升级 Pi 后，应检查四个内置扩展名称以及 `--no-extensions`、`-e` 的加载语义是否仍然兼容。

新建委派的已配置候选是“Pi 运行时可用 ∩ scopedModels 允许 ∩ 已配置精确 model+thinking 且 thinking 受运行时支持”的组合。非空 scope 只限制基础模型；条目的 `thinkingLevel` 不是显式委派强度白名单。只要过滤后存在至少一个可执行已配置组合，就只在已配置组合中按模型等级与标签规则选择，不启用主模型回退（即使当前主 Agent 的组合没有配置）。

过滤后可执行已配置组合为空时（模型池为空，或非空池中的条目全部因超出 scope、模型运行时不可用、thinking 不受支持等原因成为孤立配置），如果当前主 Agent 的 `ctx.model` 和 `ctx.thinkingLevel` 均存在，基础模型仍在 Pi 运行时可用列表与 scope 内，并且 Pi 支持该强度，扩展会把这一精确组合作为唯一新建候选。目录和 `/agents` 诊断用 `source=main-agent-fallback` 标记它，label 按模型池配置的同一规则派生，但没有 `level` 字段，也没有从标签文件派生的 `tags`，不参与这两项筛选。请求其他模型或主 Agent 的其他强度都会被拒绝，不会自动替换或改派。主模型运行时信息不足、不可用、超出 scope 或强度不受支持时，仍然没有可委派候选。配置解析失败（如非法 TOML、旧字段或非法 `level` 值导致原子失败）时没有任何候选，也不启用主模型回退。resume 始终沿用 runtime-only 规则，不受主模型回退影响。

扩展还向主 Agent 注入独立的 `sharp_agents_runtime_models` section，标题为“Pi 运行时基础模型目录（仅供 sharp-write-model-pool 配置）”，逐项包含 `provider/modelId`、输入模态和 `thinking_supported`。该目录不受 scope 或模型池配置限制，只供 `sharp-write-model-pool` 展示和接受配置候选，不是委派候选；其中保留的 `thinking_supported` 只供配置助手判断可配置的 thinking，主 Agent 不得据此选择委派模型或 thinking，委派的 `model` 与 `thinking` 只能从委派候选目录的同一条候选记录精确复制。

模型排除配置位于用户级 `config.toml` 的 `[model_pool]` 表（`excluded_models` 与 `excluded_prefixes`），由 `loadConfiguration` 读取和校验字段类型与取值，非法类型或非法值会使整份配置原子失败；但运行时不用排除项过滤候选，因此不改变 `buildModelCatalog`、`resolveModel`、resume 或 `scopedModels`。排除项只供 `sharp-write-model-pool` 构建候选时过滤。`excluded_models` 对完整 `provider/modelId` 做精确匹配，`excluded_prefixes` 对完整 `provider/modelId` 使用 `startsWith` 前缀匹配，两者都是字符串数组，默认 `[]`。`config.toml` 不存在、`[model_pool]` 表不存在或字段省略时按 `[]` 处理；非法 TOML、`[model_pool]` 未知字段、字段类型错误或读取失败会阻止 skill 写入 `model_pool.toml`。配置助手从全部运行时模型中应用这些排除规则，完整展示剩余模型及其思考强度、输入模态和标签，并报告运行时总数、可选数和排除并集数量。示例默认不排除任何模型，见 `examples/config.toml`。

排除配置只能由用户手动调整，skill 只读不改 `config.toml`，也不修改 scopedModels。scopedModels 只影响实际委派；助手可以展示和配置 scope 外模型，但运行时若仍被 scope 排除，委派会失败，需要用户通过 `/scoped-models` 动态调整。修改排除规则后需重新调用 `/skill:sharp-write-model-pool` 全量重建模型池，并在任务全部结束后执行 `/reload`（`/reload` 会取消所有排队和运行中的任务）。使用 `/scoped-agents` 保存时会保留 `[model_pool]` 字段值，但可能重排键顺序或丢失 TOML 注释。

迁移提示：从旧版本升级的环境，需把 `<agent-dir>/sharp-agents/model-excluded.toml` 中的 `excluded_models`、`excluded_prefixes` 手动迁入用户级 `config.toml` 的 `[model_pool]` 表并删除该旧文件；扩展与 skill 均不再读取 `model-excluded.toml`（即使残留乱码也不影响运行时，但应迁移后删除）。若还存在更早的 `model-candidates.toml` 残留，也将其排除字段手动合并进 `[model_pool]` 后删除。

`model-tag.toml` 同时由扩展运行时和 `sharp-write-model-pool` 读取。它使用 `[models."kimi-coding/k3.1-pro"]` 这样的完整 `provider/modelId` 表键，每个条目必须包含 `tags` 字符串数组，且不能含其他字段。运行时按完整模型精确派生内部 `tags`，用于委派目录和标签筛选路由；用户级和受信任项目级模型池条目都使用这一来源。匹配不经过 label、简写或 thinking，同一模型的所有 thinking 条目继承同一数组。文件不存在、模型无条目或数组为空都表示运行时目录标签和配置助手展示标签为 `[]`。数组项必须非空、已经 trim 且不含换行或 NUL，空数组合法；非法 TOML、未知字段、非完整模型表键、类型或字符串校验失败会使运行时配置加载原子失败，并阻止 skill 写入模型池。配置助手展示的完整运行时候选列表会逐项列出从该文件得到的标签（包括 `[]`）并标明来源，但不会把标签写入模型池，也不接受每次手动输入标签。该文件只能由用户手动维护，全量重建不会改写它，示例见 `examples/model-tag.toml`。单独修改 `model-tag.toml` 后执行 `/reload` 即可生效，不需要重建模型池；重载会取消所有排队和运行中的任务，执行前必须等待这些任务结束。

从旧版本迁移标签配置时，将旧的模型能力文件改名为 `<agent-dir>/sharp-agents/model-tag.toml`，并把条目内的旧能力字段改名为 `tags`（值仍为字符串数组）后删除旧文件；扩展与 skill 不再读取旧能力文件和旧字段名。

`model_pool.toml` 不设置顶层 `version` 字段，也不保存 `tags`。每个表是一组独立配置，例如 `[models."k3.1-pro-high"]`，条目只含五个字段：必填的 `model`、`thinking`、`level`、`label`，以及可选的 `modalities`（默认 `["text"]`）。`level` 是固定 `model + thinking` 组合的“模型组合等级”（简称模型等级），必须是精确单值标量字符串，例如 `level = "M2"`，只接受精确 `M0`、`M1`、`M2`、`M3` 之一；同一模型不同 thinking 可以配置不同等级。旧 `max_supported_task_difficulty`、旧 `difficulty`（含旧难度数组和旧标量写法）、已废弃的内嵌能力字段以及 `level` 中填写的旧 L 值（如 `"L2"`）都会被严格拒绝，使配置加载原子失败，须手动迁移并重新按组合定级，不做自动换算。表键与 label 都等于“完整 model 去掉首个 provider/ 前缀后的 modelId + `-` + thinking”。同一模型可以有多个强度，但同一 `model + thinking` 和 label 必须唯一。其他未知字段同样会使配置加载失败。通过配置助手生成时，`modalities` 取自 Pi 运行时完整输入模态，条目不得包含 `tags`；目标组合输入只接受模型简写、thinking、单个模型组合等级三列（如 `step-5 high M2`），第三列拒绝逗号多值，助手不猜测等级、不写 `tags`。完整示例见 `examples/model_pool.toml`。

`level` 描述固定 `model + thinking` 组合的模型组合等级，只表示能力等级与选择偏好，不等同于任务等级或 thinking；目录行展示为 `level=M2`（标签展示为 `tags=图片识别`）。模型等级 `Mn`（ModelLevel N）与任务难度等级 `Tn`（TaskLevel N）相互区分：

| 模型等级 | 含义                                                                                    |
| -------- | --------------------------------------------------------------------------------------- |
| `M0`     | 几乎无思考能力的小模型                                                                  |
| `M1`     | 有一定思考能力，但参数量不大、长任务表现欠缺                                            |
| `M2`     | 主流中高档模型，bench 表现不错，长任务优于 `M1`，可胜任大多数困难任务，是模型池绝对主力 |
| `M3`     | 旗舰顶级模型，因资费/额度限制一般不轻易使用，用于拔高整个模型池的能力上限               |

任务难度 `Tn` 只描述任务本身：

| 任务难度 | 含义                                                                 |
| -------- | -------------------------------------------------------------------- |
| `T0`     | 简单信息检索与获取、日志筛选与统计、文本翻译等不太依赖思考能力的任务 |
| `T1`     | 风险低、规则明确或实现路径清晰的工程任务                             |
| `T2`     | 需要较强推理、综合分析或架构判断的任务                               |
| `T3`     | 极高难度或极高风险的任务                                             |

普通路由在硬限制过滤后的可执行已配置组合中按以下顺序选择：`Tn` 优先 `Mn`，无同级就近向上 `M(n+1)..M3`，同级和更高都没有时允许就近向下 `M(n-1)..M0` 兜底。完整偏好顺序为：

- `T0`：`M0` → `M1` → `M2` → `M3`
- `T1`：`M1` → `M2` → `M3` → `M0`
- `T2`：`M2` → `M3` → `M1` → `M0`
- `T3`：`M3` → `M2` → `M1` → `M0`

因此允许 `T3` 任务在没有可用 `M3` 时降级选择 `M2`、再 `M1`、最后 `M0`，模型等级只决定偏好顺序，不构成承接准入限制，`T3` 也不限定只能使用 `M3`；同一等级内多个候选再按模态、thinking 与任务适配度选择。“只有任务本身就是 `T3` 时，首次任务定级才能直接定为 `T3`”是任务定级规则，不是模型选择限制。`model-tag.toml` 中的 `tags` 只记录图片识别等确有区分度的标签，普通任务类型不作标签，无标签时用 `[]`。标签路由先应用硬限制并筛选 `tags` 覆盖任务需求的可执行已配置组合：标签匹配集合非空时，只在标签集合内按上述等级顺序选择（允许低等级标签组合兜底，例如 `level=M1` 且带 `tags=图片识别` 的组合可承接 `T2` 图片任务）；标签匹配集合为空时，才回退普通可执行已配置候选按同一顺序选择。任务无标签需求时直接在普通可执行已配置候选中按上述顺序选择。等级选择、降级与标签路由都不能绕过 scope、运行时可用性、运行时模态、组合 thinking 受运行时支持、配置存在性或 `agent_type` 等硬限制。

`billing_type`、`size`、`strengths`、`excluded_tasks`、`notes`、`thinking_levels` 不是当前结构的有效字段，出现时会明确报错。无法读取、非法 TOML 或结构校验失败都会使整份配置原子失败，需要用户或开发者手动修正。配置错误时，扩展仍注入完整运行时目录供配置助手查看和用户修正，但不提供任何可执行委派候选，也不启用主 Agent 回退。

用户级文件缺失且合并后的受信任项目配置也没有有效候选时，扩展才在 `sharp_agents_models` section 末尾显示初始化提示。提示会说明当前没有可委派候选，并指引用户手动调用 `/skill:sharp-write-model-pool`（按模型简写、thinking、单个模型组合等级三列提供目标组合，如 `step-5 high M2`），不会猜测模型组合等级或标签；完整运行时模型只在独立的 `sharp_agents_runtime_models` section 展示，不在初始化提示中重复嵌入。项目-only 配置已有合法候选或主 Agent 回退有效时不显示。该 skill 只按当前结构全量重建配置，未列出的旧组合会在全量重建时删除；完整组合列表通过全部校验后，展示现有配置、完整目标、增删差异和完整 TOML 草稿，随后将完整 TOML 直接覆盖写入 `model_pool.toml`，写后重新读取、解析并做完整语义比对，不再询问或等待二次确认；用户只要求查看、讨论或生成草稿时不写入；现有模型池含旧 `max_supported_task_difficulty`、旧 `difficulty`、`level` 中的旧 L 值或已废弃内嵌能力字段时不再兼容忽略，skill 会停止并提示用户先手动迁移并重新按组合定级（不自动换算），其他无效内容同样需先手动修正。写后校验成功后，先等待所有排队和运行中的任务结束，再执行 `/reload`；重载会取消这些任务。仅修改 `model-tag.toml` 后同样只需 `/reload`；修改 `[model_pool]` 排除项后需重新全量重建模型池。

## 系统提示词分层与缓存/刷新

扩展每次 `before_agent_start` 按固定顺序写入四个命名 section；Pi 分别包装为 `<sharp_agents>`、`<sharp_agents_agents>`、`<sharp_agents_models>`、`<sharp_agents_runtime_models>`，四个键始终非空且不删除：

| section 键                    | 内容与刷新方式                                                                                                      |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `sharp_agents`                | 纯静态 routing 契约，不拼动态 agent、模型目录、配置路径、初始化状态或错误文本                                       |
| `sharp_agents_agents`         | `## 当前启用的 Agent` 目录，仅列当前 `scopedAgents` 允许的类型                                                      |
| `sharp_agents_models`         | `## 当前可用模型（委派候选）`，配置失败时说明工具不可用且无候选，初始化提示只附在本 section 末尾                    |
| `sharp_agents_runtime_models` | `## Pi 运行时基础模型目录（仅供 sharp-write-model-pool 配置）`，完整运行时模型不受 scope 或模型池限制，不是委派候选 |

动态字段在进入 XML section 前压平换行并转义 `|`、`&`、`<`、`>`，防止 description、tags、label 或错误文本伪造 `</sharp_agents...>` 闭合标签。agent 按 `name` 码点排序；候选模型按完整 `provider/modelId`、固定 thinking 顺序（`off,minimal,low,medium,high,xhigh,max`）和 label 码点排序；运行时模型先按 provider、再按 id 码点排序。排序与转义保证输入顺序变化不改变目录文本。

扩展每次运行都写入四个 section 的当前完整期望值，Pi 对照 transcript 中的 section 名做 diff，只向模型追加变化的 section patch。扩展不返回 `systemPrompt`、不设置 `forceSystemPrompt`，也不改写 `sections.preamble`；不使用内存 `lastSent` 跳过赋值，以免 compaction、分支切换或恢复会话后提示词与模型实际状态不一致。原生支持 mid-conversation system 消息的模型只收到变化 section 的 patch；不支持的模型（例如 Gemini、Bedrock Converse 的折叠路径）会把 system 消息折叠回 leading prompt，仍可能缓存 miss。静态 section 在前、动态 section 在后只能尽量保持未变前缀并减少 patch，不能保证所有 provider 都缓存命中。

`Agent` 工具的 `description`、`parameters` 也随每次请求发送，工具 `description` 同样占用请求 token。把长协议从 system 移到工具声明本身不会减少总输入 token；收益来自删除重复长文、压缩常驻 routing 和按需查阅 `sharp-help`，而不是简单搬家。模型在生成参数前主要依赖 `Agent` 工具 `description`、参数 schema 的字段 `description` 和一行 `promptSnippet`；`execute` 内的运行期纠错必须进入工具返回的 `content`（本扩展通过 `run.error.message` 生成），不能只放在 UI 使用的 `details` 中。schema 错误沿用 Pi 原生 `Validation failed for tool "Agent"` 格式，扩展不自定义该格式，也不把严格 schema 放宽后手工伪造同样的错误；重复 schema 失败时的补充纠正由重发守卫在下一次模型请求前追加，不改变原生错误文本。

`skills` 继续使用 Pi 原生 `skills` section。扩展只给 `systemPromptOptions.skills` 赋一个按 `skill.name`、再按 `skill.filePath` 码点排序的浅拷贝新数组，保留 `disableModelInvocation` 项交给 Pi 过滤，不直接写 `sections.skills`。新增或修改 skill 后仍按 Pi 的规则执行 `/reload`；若未重新扫描到资源，重启 Pi 并检查诊断与对应 `/skill:<name>` 命令。

刷新边界如下：

- `model_pool.toml`、`model-tag.toml`、`config.toml`、自定义 agent Markdown 和 `scoped_agents` 是会话快照，磁盘修改后须先等待所有排队和运行中的任务结束，再手动 `/reload`；重载会取消这些任务。
- live 的 `scopedModels`、`modelRegistry.getAvailable()`、当前主模型与 thinking 在下次 run 自动重新计算，只 patch 发生变化的对应动态 section；这不等于重新读取磁盘模型池或 agent 文件。
- 模型池配置快照与工具执行时的模型/scope getter 使用同一当前状态，避免“目录已刷新但 execute 仍用旧快照”的不一致。
- `model_calibrate` 是独立 section，每次 run（含 resume）重读当前模型的校准 TOML，保存后下次运行生效、免 `/reload`。本次只调整四个委派 section 的写入与刷新，不改校准机制；用户自有校准片段继续生效，应避免写入与常驻契约冲突的冗余规则，也不在本轮修改用户 TOML。

### 委派文档分层

委派说明分三层，各自只承担一种职责：

| 层         | 载体                                                                               | 职责                                                                                                            |
| ---------- | ---------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| API 短描述 | `Agent` 工具 `description`、参数 schema 与字段 `description`、一行 `promptSnippet` | 调用形状、必填字段、取值来源、最小示例和简短错误恢复规则；字段数量、长度与字符限制以这一层和 schema 为唯一权威  |
| 工作流     | `resources/routing.md`（注入静态 `sharp_agents` section）                          | 何时委派、Explore/Worker/Reviewer 流程、并行与 resume 策略、模型选路和阻塞处理；不复述字段约束                  |
| 参考与排障 | `README.md`、`sharp-help` skill 与 `references/`                                   | 完整字段表、`prepareArguments` 兼容语义、错误阶段与 `kind` 表、重发守卫行为与诊断计数、配置和边界示例；按需查阅 |

三层出现分歧时，调用格式与参数约束以工具描述和 schema 为准，工作流规则以 routing 为准，完整语义与排障以参考层为准。

## Agent 定义

内置定义位于 `resources/agents/`。用户级定义位于 `getAgentDir()/agents/*.md`，项目级定义位于 `.pi/agents/*.md`。同名覆盖顺序是内置、用户级、受信任项目级。

```markdown
---
name: explore
description: 只读分析需求与项目现状、向用户澄清需求并设计可并行执行的方案，也承担代码库、日志和本地资料的只读事实检索
tools: read, grep, find, ls
---

你是只读探索与方案设计 subagent，在修改类任务中承担类似 Plan 模式的需求分析与方案设计职责，只读调查指定范围并返回事实、澄清问题或最终执行方案。
```

`name`、`description` 和正文必填，`tools` 可选。注入目录中的 agent `description` 是主 Agent 的选路元数据，不是要求主 Agent 执行的命令。省略 `tools` 表示使用子进程默认工具。`model`、`thinking` 和 `thinkingLevel` 不会生效；模型和推理强度只能来自 `Agent` 调用。

项目级同名覆盖不能扩大前一层定义的工具权限。两层都省略 `tools` 时可以继续继承；两层都显式声明时，项目列表必须是前一层列表的子集。由于父会话的活动工具不等于子进程默认工具，一层省略而另一层显式声明的非对称覆盖会被保守拒绝。新发现的项目级 agent 仍按项目信任和执行确认流程处理。

## 委派任务

`subagent_arr` 是必填调用参数，数组长度为 `1` 时是单个委派，大于 `1` 时共享全局限流队列并行执行；可以只含新建项、只含 resume 项，或在同一数组中混合两种任务。每个任务必须显式提供 `mode`，严格取 `"create"` 或 `"resume"`；字段名是 `mode`，不是 `running_mode`。Pi schema 先要求 `mode` 存在且为精确字符串，再严格检查允许值，不根据 `resume` 是否存在推断模式，不 trim，也不忽略大小写。缺失、空、非字符串或非法 `mode` 都在 schema 阶段被拒绝。没有真实现存 `agent_id` 时必须使用完整 create；严禁虚构 ID。

两种模式的完整形状为：

- create：`{mode:"create",label,agent_type,model,thinking,prompt}`。
- resume：`{mode:"resume",label,resume,prompt}`。

| 字段         | 类型   | 必填模式       | 约束与默认值                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ------------ | ------ | -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `mode`       | string | create、resume | 无默认值；只接受精确的 `"create"` 或 `"resume"`；不 trim、不忽略大小写，也不从其他字段推断                                                                                                                                                                                                                                                                                                                                               |
| `label`      | string | create、resume | 无默认值；本次运行的任务短标题；trim 后非空、单行（原串不含 `\r`、`\n`、NUL），硬上限 80 字符；create 先由 schema 按原始字符串卡 `1..80`，再由 execute 查 trim 后非空与无换行/NUL；resume 由 schema 查原始 `minLength: 1`，execute 按 trim 后长度 `1..80` 且原串无换行/NUL 检查；保存与重复比较用 trim 后字符串；同一批次内任务标题必须唯一；建议控制在 20 字以内（推荐值，不是硬上限）；resume 必须根据本轮任务重新生成，不得沿用旧标题 |
| `agent_type` | string | create         | 无默认值；当前启用目录中的精确 agent 类型                                                                                                                                                                                                                                                                                                                                                                                                |
| `model`      | string | create         | 无默认值；从当前委派候选目录的同一条记录复制的精确 `provider/modelId`                                                                                                                                                                                                                                                                                                                                                                    |
| `thinking`   | string | create         | 无默认值；只能是 `off`、`minimal`、`low`、`medium`、`high`、`xhigh`、`max` 之一，且必须精确复制同一条候选记录的 `thinking=` 值，不得从运行时基础模型目录或 `thinking_supported` 自选                                                                                                                                                                                                                                                     |
| `prompt`     | string | create、resume | 无默认值；本轮完整、自包含的任务指令                                                                                                                                                                                                                                                                                                                                                                                                     |
| `resume`     | string | resume         | 无默认值；当前父会话可见 records 中存在、当前不在排队或运行中、且具有磁盘上已落盘持久子会话文件（`sessionFile`）的真实 `agent_id`；不要求上一轮 `status` 为 `completed`                                                                                                                                                                                                                                                                  |

`mode` 合法后，运行时按模式白名单复制到新任务数组，不修改原始输入。create 只保留 `mode`、`label`、`agent_type`、`prompt`、`model`、`thinking`，不保留 `resume` 或未知字段；resume 只保留 `mode`、`label`、`resume`、`prompt`，不保留 `agent_type`、`model`、`thinking` 或未知字段。`running_mode` 不属于任何模式白名单，不能代替 `mode`。

最小新建示例：

```json
{
  "subagent_arr": [
    {
      "mode": "create",
      "label": "梳理认证模块",
      "agent_type": "explore",
      "model": "provider-a/small-model",
      "thinking": "low",
      "prompt": "只读调查认证模块，返回相关文件、入口函数和调用关系，不要修改文件。"
    }
  ]
}
```

只有当前父会话可见 records 中存在该 `agent_id`、当前不在排队或运行中，并且存在持久化子会话文件（`sessionFile` 字段存在且文件在磁盘上存在）时，才能用该真实 ID resume；上一轮 `failed` 或 `aborted` 但已建立并落盘持久子会话的 create 同样可 resume，不要求上一轮 `status === 'completed'`。预检失败且从未创建 AgentRecord 的任务没有真实 ID（诊断中显示 `(not created)`），必须完整 create。最小恢复示例中的尖括号内容必须替换为真实 ID，不得原样提交：

```json
{
  "subagent_arr": [
    {
      "mode": "resume",
      "label": "修复登录接口类型错误",
      "resume": "<从上一次已持久化的运行结果中复制的真实 agent_id>",
      "prompt": "根据最新类型错误继续修复登录接口。保留上一轮修改，运行受影响的类型检查，并返回本轮新增改动和验证结果。"
    }
  ]
}
```

`label` 是本次任务的短标题，应高度概括任务内容，并使用与用户输入相同的语言；中文请求使用中文标题，英文请求使用英文标题。建议控制在 20 字以内（推荐值，不是硬上限），长度、单行与批次唯一性约束见上表。不要复制模型池目录中的配置 label，也不要用模型名、思考强度或 `agent_type` 代替任务标题。模型池配置的派生 label 只标识模型组合，不再作为任务标题传入。

参数链路顺序为 `prepareArguments` → Pi schema 校验 → `execute`，`AgentParams` 严格 schema 不变：

- `mode` 缺失、空串、非字符串或取值不是 `"create"` / `"resume"`（包括只传 `running_mode`）时，schema 阶段直接返回 Pi 的 `Validation failed for tool "Agent": ...` 错误文本，不进入 `execute`，也不返回扩展的 `invalid_request` 结果数组。扩展不根据 `resume` 推断模式，不 trim `mode`，也不忽略大小写。
- `mode` 合法后，`prepareArguments` 按白名单复制任务（create 只保留 `mode`、`label`、`agent_type`、`prompt`、`model`、`thinking`，resume 只保留 `mode`、`label`、`resume`、`prompt`），剔除其余允许字段中的非字符串值与精确空串 `""`，丢弃跨模式字段与未知字段，不修改原对象。随后严格 schema 拒绝必填字段缺失（含因缺失或被剔除而缺失）、create `label` 原始长度大于 80、`thinking` 不在 `off,minimal,low,medium,high,xhigh,max` 枚举内（含 `thinking: "   "`）等情况。schema 失败返回带字段路径与 prepare 后参数的 `Validation failed for tool "Agent"` 错误文本，工具错误本身不附带完整 create 形状模板，整次调用不执行任何子任务；重复 schema 失败时的补充纠正由重发守卫在下一次模型请求前追加，不附在错误文本中。
- 通过 schema 后进入 `execute` 预检，单任务预检失败按单项返回 `invalid_request`，同批其他合法任务照常执行：包括纯空白字符串字段（`label`、`agent_type`、`prompt`、`model`、`resume` 为 `" "` 等；`thinking` 纯空白过不了枚举 schema）、`label` 含 `\r`/`\n`/NUL、resume `label` trim 后长度大于 80、批次内 trim 后 `label` 重复（重复标签项失败）等。提示模板按分支区分：create 的必填字段纯空白与 create `label` 含换行/NUL 错误附带 `CREATE_SHAPE_HINT`（完整 create 形状 `{ mode: create, label, agent_type, model, thinking, prompt }`，提示省略 `resume`）；resume 的 `resume` 纯空白（`第 N 个任务必须提供 resume`）以及后续执行预检中的 `unknown_resume` 错误附带 `RESUME_OR_CREATE_HINT`，同样包含该完整 create 形状模板，提示改用真实 `agent_id` resume 或改用 `mode=create` 完整新建且不得虚构 ID。仅 resume 的 `prompt` 纯空白（`…必须提供 prompt`，前缀为任务 `label` 或 `第 N 个任务`）、label 非法或重复 `label` 的错误不附上述形状提示；schema 阶段错误也不附这些扩展提示。这里的精确空串 `""` 仅指长度为零的字符串，不含空格。
- 任务数上限属于批次级预检：当任务数超过配置 `max_tasks_per_call`（该值 `1..8`）但未超过工具 schema 的 `maxItems: 8` 时，schema 放行而预检拒绝整批——返回的结果数组中所有项都是 `invalid_request`（消息为 `任务数必须在 1 到 N 之间`），整批不执行任何子任务，不会只执行其中合法项（任务数超过 8 则更早由 schema 拒绝）。

为了减少同一 schema 错误被原样重发，扩展记录 `Agent` 的 schema 失败：首次失败只记录；同一失败签名第二次出现后，在下一次模型请求前追加一条一次性纠正消息，提示对照 `Received arguments` 修正缺失或非法字段并给出正确形状。该消息只提示，不会自动重试、补全参数或代替主 Agent 执行；后续 `Agent` 调用成功或失败签名变化后重置状态。扩展在 `/agents` 诊断中统计 `schemaRejected`（schema 校验拒绝次数）与 `identicalResend`（同签名重复失败次数）。这些机制只降低原样重发和部分参数错误，不能根除模型参数错误。

非空但未知或不可见的 `resume` ID 返回 `unknown_resume`，绝不自动新建；应改为使用真实 ID 续跑，或提交完整 create。严禁虚构 ID。

多个任务可以选择同一 `model + thinking` 组合，只要各自提供清晰且唯一的任务标题。同一 `subagent_arr` 内仍要求任务标题唯一；重复标题会返回 `invalid_request`。同批合法任务共享一次批次执行，结果顺序与原始任务数组一致；create 与 resume 混合时也保持这一顺序。创建时的标题保存在 `AgentRecord.label` 中，每次运行的本轮标题保存在对应的 `AgentRun.label` 中，并用于工具行和结果识别。

resume 沿用创建时的 agent 定义快照、工具、模型和 thinking，但要求 records 中存在该 `agent_id`、当前不在排队或运行中且持久化子会话文件在磁盘上存在；没有该记录时返回 `unknown_resume`，正在排队或运行（含同批重复 resume 同一 ID）返回 `resume_busy`，无持久会话文件或快照损坏/缺失时返回 `resume_unavailable`。通过后仍会复查当前启用名单、当前扩展白名单、模型可用性、scoped models、Pi 对原 thinking 的支持、工作目录和项目信任。变化的是本轮任务标题：每次 resume 都把新 `label` 保存到本轮 `AgentRun`，`AgentRecord.label` 仍保留创建时的原始标题，已有历史 run 的 label 不改写。恢复只依赖 `agent_id` 查找会话，`label` 不参与会话查找；跨父会话 fork/clone 后的 resume 同样必须提供本轮新标题。扩展白名单不随旧 agent record 冻结；删除某个扩展后，resume 可能因原 provider 或工具不可用而失败。

不可变快照有一项安全例外：新建与跨分支克隆时已写入禁止委派提示并剔除委派工具；对早期缺少这些限制的历史快照，resume 先核对 `prompt.md` 与记录中的快照一致性，再做一次安全归一化（追加 `SUBAGENT_DELEGATION_NOTICE` 提示段、从快照工具剔除 5 个委派工具）并同步写回 `prompt.md` 与 `record.json`。归一化不改变模型、thinking、agent 类型、`AgentRecord.label` 或历史 run。

同一批次中，不同 agent 的 resume 可以并行；同一 agent 的多轮 resume 必须串行，不能为了合并同时提交。存在结果依赖或需要根据前一个任务的结果串行返工时，也应分次调用。

后来修改模型池配置文件不会改写旧快照（上述历史快照安全归一化除外），也不会单独阻止 resume。需要改变执行配置时，新建 agent 并传递必要的 handoff。

模型不可用、agent 被禁用、配置损坏、超时或 provider 报错都会作为结构化失败返回。扩展不会自动重试、改派或替换模型，也不会自动升级任务难度。运行期错误的 `kind` 如下；恢复时以工具返回 `content` 中的具体消息为准：

| `kind`                 | 含义与恢复方向                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `invalid_request`      | 单项形状、字段或标签预检失败；同批其他合法项继续。批次数超过配置上限时整批拒绝                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `configuration_error`  | 配置未初始化或原子加载失败；修正磁盘配置并等待任务结束后 `/reload`，当前不启动子进程                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `unknown_agent`        | `agent_type` 不存在；从当前启用目录选择精确类型                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `agent_disabled`       | 类型存在但未启用；改选目录中的启用类型。用户需修改磁盘启用名单，并在所有任务结束后 `/reload`；错误消息不要求模型调用交互式 `/scoped-agents`，且会说明 `/reload` 会取消排队和运行中的任务                                                                                                                                                                                                                                                                                                                                                                           |
| `nested_delegation`    | 子 agent 尝试继续委派；把后续需求返回主 Agent                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `project_agent_denied` | 项目 agent 的信任或执行确认未满足；检查项目信任与确认结果                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `unknown_resume`       | ID 未知或当前父会话不可见；使用真实可见 ID，或携带自包含 handoff 完整 create                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `resume_busy`          | agent 正在排队/运行，或同批重复 resume 同一 ID；等待结束后按依赖顺序重试                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `resume_unavailable`   | 持久会话缺失、快照损坏/缺失、快照安全归一化失败，或工作目录不一致/已失效；按具体原因恢复，需变更配置时完整 create 并携带 handoff                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `model_unavailable`    | 模型不可用或不满足新建组合条件；create 从当前候选目录的同一条候选记录复制精确 `model`/`thinking`，resume 沿用原配置，失败多因运行时可用性或 scope 变化                                                                                                                                                                                                                                                                                                                                                                                                             |
| `unsupported_thinking` | 原模型或目标 thinking 不受运行时支持；create 从当前候选目录的同一条候选记录复制精确 `model`/`thinking`，resume 必要时携带 handoff 新建                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `spawn_failed`         | 子进程启动失败；检查 provider、扩展白名单和运行环境                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `provider_error`       | provider 执行失败；按返回的错误证据排查，不自动换模型                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `model_mismatch`       | 返回模型与请求不一致；保留证据并排查 provider 或运行时                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `timeout`              | 超过任务超时；若原 `agent_id` 可 resume（持久化子会话文件存在），优先用真实 `agent_id` 携带本轮新 `label` 和自包含 `prompt` resume，让原 Worker 利用已有上下文、部分结果和文件改动继续完成任务。resume 是仍受 `execution.task_timeout_sec` 约束的新运行，不是绕过超时，扩展不会自动重试；不要机械无限 resume：多次超时无实质进展、任务需要拆分、工具/环境阻塞或原配置不适用时，按证据拆分任务、修复阻塞或等待所有任务结束后修改配置并 `/reload`，需更换模型/配置时携带完整 handoff 新建。原会话不可 resume 时携带完整 handoff 新建；超时本身不是模型能力不足的证据 |
| `output_limit`         | 输出超过任务上限；拆分任务或要求结构化摘要                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `aborted`              | 任务被取消；确认取消原因后重新委派                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `unknown_failure`      | 未分类失败；依据完整失败证据报告，不猜测原因                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |

主 Agent 收到失败后先区分模型、上下文、工具、任务拆分、环境或权限原因；确有证据表明模型能力不足而决定手动升级任务定级时，按 `T0 -> T1 -> T2 -> T3` 逐级升级，且只有任务本身就是 `T3` 时首次任务定级才能直接定为 `T3`。

## 命令

### `/scoped-agents`

编辑用户级 `config.toml` 中的全局 `scoped_agents.enabled`。未改动勾选时幂等保留磁盘上的显式原名单（含暂时未发现的名称与原顺序）或省略状态；部分勾选保留仍存活的未发现名称及其相对顺序，新勾选已知类型按名称排序追加在末尾；含未发现名称的全选仍保留数组；原本非全选的显式名单净变化后全选已知类型且不含未发现名称时，删除 `enabled` 字段转为省略（原本已是显式全量名单时未改动保存仍保留该数组，可手动编辑 `config.toml` 删除该字段）；主动全不选写入 `enabled = []` 并清空包括未发现名称在内的所有名单项。

保存只修改磁盘，不改变当前会话已经生效的快照，也不会取消任务。执行 `/reload` 后，新名单才会影响路由目录、新建和 resume；但重载会取消所有排队和运行中的任务，因此执行前必须等待这些任务结束。

### `/agents`

在对话中添加一次性的文本诊断，包括配置路径、agent 来源和启停状态、模型范围、子进程扩展白名单、运行数量、schema 重发守卫计数 `schemaRejected` 与 `identicalResend`、持久 agent ID 和子会话位置。该命令不会打开常驻面板，也不能用于直接消息或脚本编排。

## 持久数据与安全

子会话、不可变提示词快照、运行记录和事件诊断保存在 `getAgentDir()/sharp-agents/sessions/` 下，并按父会话和 agent ID 分目录。普通 `/resume` 不会列出这些私有子会话。

记录会跨 `/reload` 和进程重启保留。本版本不自动清理记录；删除前请确认对应父会话分支不再需要 resume。会话和事件流可能包含敏感代码或用户内容，应限制目录访问并谨慎分享。

子进程拥有当前用户的操作系统权限，不是沙箱。权限与只读边界主要靠 agent `tools` 列表配置，而不是全局排除全部 MCP 工具：子进程 `--exclude-tools` 固定排除 5 个继续委派工具，不排除 `mcp__*`；MCP 工具是否激活、暴露与可调用由服务器 `exposure`、`tools` 列表及 Pi 规则决定，且工具 allowlist 本身也不是操作系统沙箱。不要依赖 skill frontmatter 的 `allowed-tools` 做权限限制（Pi 会解析但忽略该字段）。白名单中的扩展会在子进程中执行代码，只添加审查过的来源。项目级 agent 是仓库控制的提示词，必须同时通过项目信任、配置允许范围和执行确认。不要在不可信仓库中启用项目级 agent。

## 开发与验证

```bash
npm install
npm run check
```

测试包括配置、agent 覆盖、模型目录、并发与取消、持久记录、JSONL 执行器、指标格式，以及使用本地受控 provider 的真实 Pi 子进程集成测试。真实子进程测试默认运行，不访问外部模型服务；需要只跑其他测试时，可以设置 `SHARP_AGENTS_REAL_PI_TESTS=0`。

主要模块位于 `src/`：配置和目录加载与执行管理分离，`tool.ts` 只接受显式路由结果，`execution-manager.ts` 不再根据任务内容改选模型。
