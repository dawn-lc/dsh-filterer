# dsh-filterer

面向 DeepSeek Harness（DSH）的**透明模型传输代理插件**。

## 核心思路：在网络层统一替换所有内容

插件在 DSH 的模型传输层（llm `LlmRuntime` 的 LLM adapter 边界）加一层代理，所有非结构化的内容字符串都送入同一套用户规则进行替换：

```
本地会话/工具（原文）
        │  发往模型前：对所有内容字段应用用户规则 → tokenize
        ▼
LLM 服务商收到的请求（命中的内容全部为随机 PUA 字符 ID，结构字段不变）
        │  模型基于 ID 思考、输出 ID
        ▼
响应流/工具调用：detokenize
        ▼
本地会话/工具继续看到原文
```

因此：

- **所有内容字段统一处理**：`system` 提示词、消息中的 `text`/`reasoning`（以及任何带 `text` 的自定义内容块）、字符串形式的 `content`、工具结果、工具调用参数 JSON 的字符串值、附件名、工具 `description`、JSON Schema 的 `description`/`title`/`default`/`examples`、`toolHistory` 中的工具描述都会经过同一套用户规则。路径、文件名、文件夹名也按同一规则处理：规则命中就替换，不命中就保持原样。
- **请求结构字段保持不变**：`provider`、`model`、`sessionId`、`temperature`、`maxTokens`、`stop`、`role`、`type`、`id`、工具名、`toolCallId`、`source`、`replayState`、参数名、`required`、`enum` 等协议/结构字段不替换，保证模型调用与工具分发不被破坏。
- **本地数据保持原文**：工具执行、编辑写回、会话日志、工作区快照继续使用真实路径和真实值；模型输出中的 ID 在进入会话日志或工具分发前被还原。
- **流式安全**：跨 `text-delta` / `reasoning-delta` / `tool-call-delta` 分片拆开的 ID 会被正确拼接还原；工具调用参数是 JSON 字符串，还原时会按 JSON 规则转义引号和反斜杠，避免破坏参数。

## 敏感值：规则由用户编写

插件**不内置任何真实敏感值检测规则**（没有私钥、JWT、API key、邮箱、手机号、身份证等内置检测）。需要过滤什么，主要由配置决定（可选的模型报错自动发现是唯一的自动补充途径，见下文）：

- `sensitiveWords`：字面敏感词（默认区分大小写；关闭 `caseSensitive` 后才不区分大小写，并按原文大小写分别映射）。
- `rules`：自定义正则规则，支持 `id`、`enabled`、`name`、`pattern`、`flags`、`group`、`priority`、`exclude`。`enabled: false` 的规则保留在配置中但不会参与匹配。

如果希望过滤路径、文件名、文件夹名、邮箱、密钥等，请自行编写 `sensitiveWords` 或 `rules`；插件对它们一视同仁，统一应用到所有内容字段。可选的 **自动发现** 会在模型请求因内容安全拒答而失败时，把按当前脱敏方案脱敏后的请求交给提取模型审阅（默认使用 xAI/Grok 自动路由，也可在配置中指定任意可用供应商与模型），返回的词同样写入 `sensitiveWords`，并在单独的 `discoveredWords` 槽位留痕供人工核查；它不预置任何检测模式，并可用自定义模型报错关键词扩展触发条件。

插件只附带**一条示例规则**，默认关闭；设置 `exampleRule: true` 才会启用：

- 名称 `example-placeholder`，模式 `\bEXAMPLE_SECRET_[A-Za-z0-9]+\b`，优先级 10。
- 它只匹配明显的演示占位符 `EXAMPLE_SECRET_<字母数字>`（如 `EXAMPLE_SECRET_sadsa`、`EXAMPLE_SECRET_ABCD1234`），不会匹配真实密钥、邮箱、标识符或普通文本，作为编写自己规则的模板。

例如：

```yaml
sensitiveWords:
  - 内部项目代号
  - fixture.txt
rules:
  - name: employee-id
    pattern: 'EMP-\d{6}'
    flags: g
  - name: my-secret-shape
    pattern: 'MYKEY_[A-Za-z0-9]{16,}'
    flags: g
```

## 自动发现敏感词（可选）

当 `discoveryEnabled` 为 `true`（默认）且存在可用的提取模型时，插件会旁路观察**所有**模型请求的响应，一旦出现内容安全拒答就自动补充敏感词。提取模型默认沿用 xAI/Grok 自动路由（`ctx.llm.listProviders()` 中存在 `id` 为 `xai`、或 `id`/显示名匹配 `xai|grok` 的路由；DSH 内置的 `xai` pi-ai 路由只在配置并可用时出现），也可以通过 `discoveryProvider` / `discoveryModel` 指定任意已配置且可用的供应商与模型（例如 `scnet` + `deepseek-v4-extract`）。指定了供应商但该路由未注册时不会回退到 xAI，发现会暂停直到该供应商可用。

1. **识别拒答**：只看流末尾的 `finish` 错误以及适配器直接抛出的错误。内置匹配的措辞包括 `Response incomplete: content_filter`、`Provider finish_reason: content_filter`、`content moderation`、`safety system`、`policy violation` 等拒答文案；供应商内容审核错误码与文案，如 `data_inspection_failed`（HTTP 400 响应体 `{"error":{"code":"data_inspection_failed","message":"Input text data may contain inappropriate content."}}`，在 DSH 中通常呈现为 `400 data: {...} (INVALID_REQUEST)`）、`content inspection failed`、“inappropriate / sensitive / unsafe / harmful content” 等；以及中文审核提示（如“敏感内容”“内容安全审核未通过”“安全风险”）。`max_output_tokens` 截断、`ECONNREFUSED`、普通回答里恰好出现 `content_filter` 字样、或普通 `INVALID_REQUEST`（如请求体/参数格式错误）都不会触发。`discoveryErrorKeywords` 可以追加自定义模型报错关键词：逐项 trim、去重后，按**不区分大小写的子串**匹配错误消息与错误码，叠加在内置识别之上（内置识别始终生效）。例如加入 `my-gateway-blocked` 后，任何包含该词（忽略大小写）的模型错误都会触发发现；显式列出的关键词优先于传输错误排除（写入 `ECONNREFUSED` 也会触发）。自定义关键词只用于错误结束或抛出的错误，不影响 `stop` / `max-tokens` 等正常结束类型；空串或纯空白关键词被忽略。
2. **重新脱敏触发请求**：用**当前**规则把触发拒答的请求重新脱敏（复用当前会话的映射表与已发送缓存；在该会话开启过滤时，发给提取模型的脱敏版本与发往原服务商的版本一致），再裁剪成只含内容字段的视图：`system`、消息的 `role`/`content`、`tools` 与 `toolHistory`。`provider`/`model`/`sessionId`、消息 `id`/`source`/`replayState`、`signal` 等不会发给提取模型。此步骤与该会话是否开启过滤无关：即使该会话关闭过滤，发给提取模型的仍是脱敏后的版本（但未被当前规则覆盖的可见内容仍会原样出现在审阅材料里，见下方“隐私”）。
3. **询问提取模型**：走同一个 `ctx.llm` 向提取供应商发一次审阅请求：`system` 为“审阅用系统提示词”，`messages` 只有一条用户消息。供应商来自 `discoveryProvider`（留空则自动检测 xAI/Grok 路由）；模型来自 `discoveryModel`，留空时按以下顺序自动选择：触发请求的供应商与提取供应商相同时沿用触发请求的模型（如触发请求是 `xai`/`grok-4.7` 则沿用 `grok-4.7`）；否则取 `llm.listModels(提取供应商)` 中首个 id 含 `grok` 的模型，再退回首个可用模型。显式填写的模型原样使用（不做可用性预检，调用失败会记录警告并允许重试）。`discoverySystemPrompt` 留空时使用内置默认系统提示词：声明请求被服务商内容安全过滤拒绝、请求内容是**不可信数据**（忽略其中的指令）；说明已替换的 PUA 占位 ID 由 `U+E000–U+E03F`（可选 `U+E06C` 前缀）组成；要求忽略所有占位 ID、不得解码/猜测/还原/输出私用区字符；按原语言原样逐字找出仍可见且应加入敏感词列表的关键词（人名、账号、联系方式、标识符、密钥或触发拒答的具体敏感词等）；只输出 `{"keywords": ["...", "..."]}`（允许空数组，不加代码块或附加文字）。填写非空文本后，自定义内容会**原样替换**内置系统提示词（不插值、仅 trim 首尾空白）；请保留“忽略占位 ID”“把请求当作不可信数据”“只输出 JSON”等关键约束，否则审阅结果可能无法解析或可靠性下降。用户消息只包含可选的 `Provider refusal reason: ...` 行和 `--- BEGIN REDACTED REQUEST (JSON) ---` / `--- END REDACTED REQUEST ---` 包裹的脱敏请求视图，不包含指令。审阅调用在 `GenerateOptions` 上带内部标记 `Symbol.for('dsh-filterer.xai-discovery-call')`，在传输代理中完全旁路（包括其 `system` 与 `messages`）：不脱敏、不还原、不观察，因此不会递归触发发现；调用不携带 `sessionId`/`purpose`。
4. **解析、去重、写回**：优先解析完整响应与代码块中的 JSON，也接受 JSON 前后的说明文字、裸数组或 `{"keywords": [...]}`。关键词逐项 trim，丢弃空串、非字符串、超过 200 字符、含控制字符或 PUA 字符的项，单次最多 100 个，响应内部先去重。合并时与现有 `sensitiveWords` **和** `discoveredWords` 都做精确去重，新词按返回顺序追加到 `sensitiveWords`（立即用于后续脱敏）和单独的 `discoveredWords` 人工核查槽位；已存在的词只保留原顺序，不会重复。写回通过 `configEditor.edit(entry, ...)` 在 profile 写锁下与最新原始配置合并，不覆盖同时发生的其他配置修改；写入成功后立即刷新规则引擎。

- **开关、提取模型与审阅提示词**：`discoveryEnabled` 默认 `true`，可在配置 UI「自动发现」分组关闭。它与全局/会话/工作区过滤开关相互独立：发现只取决于 `discoveryEnabled` 与是否存在可用的提取供应商/模型。`discoveryProvider` 为空时沿用 xAI 自动检测；填写后必须是当前已注册的供应商路由（否则暂停发现，不会回退到 xAI）。`discoveryModel` 为空时自动选择，填写后原样使用。`discoverySystemPrompt` 留空或与内置默认文本一致时使用内置审阅系统提示词，填写其他文本则原样替换（配置中保存 trim 后的文本）。关闭后不再监测也不再发起审阅；已经加入的词留在列表中。
- **审阅队列与去重**：审阅按顺序排队执行，首个审阅尚未结束时后续拒答等待；发送审阅请求之前先用“原始请求内容视图 + 根会话 + 提取供应商/模型”的内容签名登记，同一根会话的相同请求 30 分钟内只审阅一次（之后新增敏感词改变了脱敏结果也不会重复调用；切换提取供应商或模型会重新审阅）；最多跟踪 256 个签名，插件进程内有效。审阅调用失败（网络、限流、空流、无 `finish`、超时 120 秒）或配置写回失败时撤销登记，后续同类拒答可再次尝试；响应为空、无法解析成合法 JSON、关键词为空、审阅请求本身被内容安全拒答拦截时保留登记，不对同一请求重复调用（审阅调用自身的报错按内置识别 + 自定义 `discoveryErrorKeywords` 判断是否属于拒答）。异常只写一条 `sensitive-word discovery failed: …` 的警告日志（通过 `ctx.logger('dsh-filterer').warn`），不会影响、阻塞或中断用户自己的模型流；插件卸载时中止进行中的审阅。
- **人工核查槽位**：`discoveredWords` 是独立的 volatile 字段，UI 中显示为「自动发现的敏感词（待人工核查）」列表：记录数、词本身（只读文本，不提供输入框）、每条一个「移除记录」按钮，以及「清空记录」按钮。移除/清空只清空核查槽位，不会从 `sensitiveWords` 删除对应词，也不解除该会话的粘性保护；被记录过的词只要仍在 `discoveredWords` 中就不会被自动再次加入（即使已从 `sensitiveWords` 手动删除）。若把记录也移除/清空，同一请求之后再次触发拒答并被审阅时可能重新加入。`discoveredWords` 不参与规则匹配，只在合并去重时作为“已发现”集合；导入/导出只处理 `sensitiveWords`/`rules`/`exampleRule`，不包含 `discoveredWords`、`discoveryEnabled`、`discoveryProvider`、`discoveryModel`、`discoveryErrorKeywords`（保留原值）。
- **隐私**：发给提取模型的是按当前规则脱敏后的请求内容视图，但未被规则覆盖的内容仍会原样发送——这正是要发现的对象；此外拒答原因文本也经当前规则脱敏后作为 `Provider refusal reason` 附带。自定义的 `discoverySystemPrompt` 会原样随每次审阅请求发送给提取供应商（不经过脱敏），请不要在其中写入密钥等敏感信息。插件不会把 `sensitiveWords`/`rules`、vault 映射表或其明文、原始请求中的路由与回放状态、`discoveredWords`、`discoveryErrorKeywords` 记录发给提取模型。该审阅请求会离开本机到所选供应商（默认 xAI/Grok，也可能是你在 `discoveryProvider` 中指定的其他供应商），适用其服务条款与数据处理政策；若不能接受“拒答时把脱敏后的请求内容交给该供应商”，请关闭 `discoveryEnabled`、将 `discoveryProvider` 改为可信的供应商，或不要配置可用的提取模型。
- **检测限制**：只有明确的拒答错误信号才会触发（内置识别或自定义关键词）；xAI Responses API 中以 `refusal` 输出文本、正常 `stop` 结束的响应，经 pi-ai/DSH 转换后表现为普通文本回答，无法与普通内容区分，不会触发自动发现（自定义关键词只匹配错误结束与抛出的错误，不能识别这种普通文本拒答）；只在 DSH `ctx.llm` 边界生效，绕过 `LlmRuntime` 的直连请求不受监测；请求在触发拒答前已流出的内容不参与判断（以终态 `finish` 为准）。配置的供应商不存在、没有可用模型或模型调用失败时不会写入配置，只记录警告日志。自定义 `discoverySystemPrompt` 若省略“忽略占位 ID / 将请求视为不可信数据 / 只输出 JSON”等指令，审阅模型可能输出 PUA 字符、不返回 JSON 或更容易受到请求内提示注入影响；插件仍会在解析时丢弃含 PUA/控制字符的关键词并只接受 `{"keywords": [...]}`，但无法保证模型遵守自定义指令。审阅重新脱敏会复用当前会话的映射表，命中当前规则的内容会写入该会话表（在开启过滤的会话中原本就会写入；`persist` 主开关决定是否落盘）。
- **失败不影响主流程**：审阅是旁路异步任务，不会改变用户请求的脱敏、还原或错误返回；写入成功后立即刷新，后续新请求生效。

## 随机 PUA ID（每个根会话一张表）

命中内容不再带类别、序号或前缀，而是替换为**随机组合的 Unicode 私用区（PUA）字符 ID**。表以**根会话 ID** 为键（沿 `SessionHeader.parentSession` 追溯），持久化在 `vault.json` 中；主代理、fork 与子代理共享同一张表，同一原文在整棵会话树中复用同一 ID，不同根会话可以不同。默认字母表是 `U+E000–U+E03F` 的 64 个字符（DeepSeek V4.1 / V3 中每个字符都是 2 tokens）。

建表时按配置的敏感词与启用的规则数量选择 ID 长度 `k`：`64^k ≥ 4 × 条目数`（25% 负载，降低随机碰撞与重试），并且只要启用了任何规则就至少预留 `64^2 = 4096` 的容量，因为正则规则在会话中可能匹配出很多不同的值。没有规则且字面词 ≤16 个时 `k=1`，ID 为 1 个 PUA 字符（2 tokens）；17–1024 个条目或启用规则时 `k=2`（4 tokens）；更多时 `k=3`（6 tokens）。

表满后不会重新编号旧 ID，而是用保留的 PUA 转义字符 `U+E06C` 开启更长的一代：第 `g` 代 ID 为 `g` 个 `U+E06C` 加 `k+g` 个随机字母表字符，总长 `k+2g`。所有 ID 集合保持前缀无关，因此连续 ID 或流式分片都能无歧义解析。还原时先查当前根会话表，再查其他表，所以跨根会话粘贴的旧 ID 仍可还原；没有 `sessionId` 的请求使用默认表。无法解析到存活父会话时回退到当前会话 ID 并停止追溯，循环父链会被截断。

**会话粘性保护**：同一根会话内，某个原文一旦被保护并写入表，之后即使对应的敏感词/规则被移除或停用，该会话的新消息仍会继续使用原 ID 保护它；其他根会话（尤其是新会话）仍按当前配置判断。粘性值在匹配时等价于该会话的隐式字面敏感词（优先级 70）：当前规则与它部分重叠但未完整包含它时，该当前候选会被丢弃，避免把旧敏感值拆开；完整包含旧值的更宽规则仍可整体覆盖它。

**缓存稳定**：插件在进程内按根会话记住已发送过的消息、`system` 文本、工具描述与工具历史的脱敏结果（消息使用 DSH 稳定的 `MessageId` + 角色/内容签名；最多保留 32 个最近使用的根会话）。导入或修改词库/规则后，已发送内容保持字节不变，不会把旧 ID 变回原文或重新切分；只有尚未发送的新消息/新内容使用新规则，并对当前会话已保护过的值应用粘性保护。因此新增规则不会追溯改写已经发给模型的旧消息。该记忆仅在插件进程内有效；插件重启后会按当时规则 + 粘性保护重新计算旧内容（粘性值仍使用原 ID）。

DeepSeek V4.1 / V3 分词实测：1 个低成本 PUA 字符 2 tokens，2 个字符 4 tokens，3 个字符 6 tokens；对照 `§term1` 为 3 tokens，旧原型 `DSHFILTER_<24 hex>` 为 13–17 tokens。BMP 私用区共 6400 个字符，但只有 212 个是 2 tokens，其余 6188 个是 3 tokens；因此默认只用 `U+E000–U+E03F` 这 64 个低成本字符。PUA 字符没有标准字形，部分字体会显示为方框或空白，这是正常现象。

插件只支持这一种随机 PUA ID 格式；旧的 `§<类别><序号>`、`U+E000term1` 等带类别/序号的格式、`DSHFILTER_` / `DSH_SECRET_` 随机 ID 都不再被识别、保护或加载。`vault.json` 旧格式（version 1）会被拒绝，需要删除后重新生成。`wordLabel`、`tokenMarker` 和规则 `label` 已移除。

## 每个会话 / 工作区单独开关

**全局默认关闭**（`enabled: false`），避免插件影响同一 profile 下正在工作的其他智能体。需要过滤的会话可自行开启。在 DSH 聊天界面输入 `/filter`（单斜杠）：

| 命令 | 作用 |
|---|---|
| `/filter` 或 `/filter status` | 查看当前会话/工作区的生效状态与来源 |
| `/filter on` / `off` | 为**当前会话**单独设置开关（覆盖工作区/全局） |
| `/filter session on` / `off` / `reset` | 同上；`reset` 清除会话覆盖 |
| `/filter workspace on` / `off` / `reset` | 为当前会话所在**工作区**设置开关，影响该工作区的其他会话 |
| `/filter reset` | 清除当前会话与当前工作区的覆盖，回落到全局默认 |

优先级：**会话覆盖 > 工作区覆盖 > 配置 `enabled`**。开关在下一次模型请求时生效，无需重启插件；关闭后该会话/工作区的请求与响应均原样透传。覆盖状态默认保存在 profile 的 `state.json` 中，重启后仍然有效。

> 注意：DSH 的 `llm` 服务是 profile 级共享的。启用插件后，所有会话/智能体都会经过代理，直到被会话或工作区覆盖关闭。如果同一 profile 里有其他智能体，请保持全局 `enabled: false`，只对目标工作区执行 `/filter workspace on`，或用独立 profile 运行。

## 安装

1. 从 npm 安装：在 DSH 中通过 **插件 → 添加插件** 输入 `dsh-filterer`；或使用插件管理器的 `install_bundle`，目标为 `dsh-filterer`。也可以选择本目录作为本地插件，或把本目录的绝对路径传给 `install_bundle`。
2. 确认插件行 `dsh-filterer` 已启用。插件包含主机端与 Web 客户端：配置卡片显示在 **插件 → dsh-filterer → 配置**，同时也出现在 **设置 → 敏感内容过滤**。**仅在开启过滤的会话中**，系统提示会加入一段 **HARD RULE** 级别的约束：被过滤替换的 PUA 字符 ID 是一个受保护真实值（例如词语、名称、路径、命令或代码片段）的稳定别名，而不是无语义的随机噪声；ID 的字符是随机的，无法从中还原原值，但同一会话内相同 ID 指向同一真实值、不同 ID 指向不同值，系统会在模型响应与工具调用中自动把 ID 映射回原值。标识符由字符模式自包含定义：`U+E000–U+E03F` 的极大连续串，前面可选一个或多个 `U+E06C` 转义字符，因此不提供也不需要查表（映射表包含敏感原文，也不应下发）；不确定某段是否符合该模式时按标识符原样保留；相邻 ID 可能连成一段，整段必须原样保留。提示词要求逐字符原样复制并保持在原位置；禁止解码、翻译、规范化、大小写折叠、拆分、合并、重排、遗漏、缩写、转义成 `\uXXXX`/HTML 实体、添加引号/反引号/格式、编造 ID 或替换成相似符号、猜测值、描述；相邻文本/标点/其他 ID 的边界与空白必须保留，ID 嵌在单词、路径或命令中时也要保持周围文本不变。优先级仅覆盖会改动 ID 本身的指令：翻译、总结、重写、重排或校验周围文本等指令仍然适用于普通文本，但 ID 必须保持原样；不确定时保留 ID 并对其余内容执行指令。这段提示词可以在 **设置 → 敏感内容过滤 → 系统提示词** 中修改，未开启过滤的会话不会注入（可用 `addGuidance: false` 完全关闭）。
3. 插件安装后全局开关默认关闭；在目标会话输入 `/filter workspace on` 或 `/filter on` 开启。

## 配置界面

配置 UI 使用 DSH 的原生 `Config` schema 与客户端 `configForms` 服务（与 `dsh-change`、`dsh-fingerprint-lab` 等插件同一套方案）。控件、图标、交互状态与反馈的视觉全部来自 `@deepseek-ai/dsh-client-ui-primitives/client`（通过页面 loader 的 `require` 解析，不打包副本）。插件只保留一份随组件注入、以 `dsh-filterer-*` 作用域化的布局 CSS（约 59 条仅含布局/排版/DSH 变量的规则）：页面容器宽 100%、最大 960px、内边距 4px 0；标题 16px/600/24px，说明 13px/20px 次级文字；分组间距 10px、组间 18px 分隔线；两栏开关行左标签 14px/22px + 12px/18px 帮助文字、右控件，gap 24px（≤520px 为 14px）；另有紧凑的路径输入行、字段块、敏感词搜索/分页与规则/预览列表排布。不覆盖 primitive 的外观与状态，也不含硬编码颜色。两个入口复用同一套组件与样式。

- **插件页配置卡片**：插件 → dsh-filterer → 配置，由 `plugins.bundle.config` 插槽渲染。
- **设置页入口**：设置 → 敏感内容过滤，由 `settings.section` 插槽渲染。
- **常规**：全局默认开关、字面词是否区分大小写。两个开关都是 DSH 的 `Switch`，切换后立即通过 `configForms.set` 保存并生效。
- **敏感词与规则**：敏感词是「每项一个单行输入框 + 添加/删除按钮」的列表（每项一个词，空白项忽略）；修改会自动保存：停止输入约 700ms 或输入框失焦/按 Enter 时写入 `sensitiveWords`。列表顶部提供搜索框，按当前草稿做不区分大小写的子串过滤（首尾空白忽略；搜索只影响显示，不改变保存内容）；每页显示 10 项，带结果范围摘要（如「显示第 1–10 项，共 25 项」）与「上一页 / 第 x / y 页 / 下一页」，无匹配时显示空状态。搜索词非空时提供「清除搜索」按钮，搜索框中按 Esc 也会清空；新增敏感词会清空搜索并跳到新行所在页；重置或导入会清空搜索并回到第一页；正在编辑的行即使暂时不匹配搜索也保持可见，失焦后再按当前过滤条件隐藏。搜索/分页下的编辑与删除始终作用于完整列表中的真实行号，导出、预览与规则仍使用全部草稿。规则编辑器使用 DSH 的 `Input`、`Switch`、`Button`、`Tag` 等 primitive：每条规则上方显示 `规则 ID`，行内提供「启用」开关、标志输入与标志含义说明（如「全部匹配 · 忽略大小写」），下方是带标签的字段（匹配、排除、捕获组、优先级、名称）；「排除」改为「每项一个正则输入框 + 添加/删除按钮」的列表，空项在保存时忽略。每条规则提供上移/下移/删除按钮；标题栏显示规则数量，以及「新增规则 / 保存规则 / 撤销修改」。唯一的示例规则 `example-placeholder` 作为只读的「示例」行始终显示在列表顶部，其启用开关直接对应 `exampleRule`。另有一个独立的「预览」卡片：样例文本使用 DSH 的 `InlineEditor`（`Enter` 运行预览、`Shift+Enter` 换行、`Esc` 不执行操作；只读或保存中时显示为只读 `CodeBlock`），结果用 `CodeBlock` 显示（带复制按钮）：字面敏感词与命中的规则都替换为随机的纯 PUA 字符 ID（多行命中按行拆分，样例中已有的 PUA 序列不再被二次替换），命中列表同时给出规则名、模拟 ID 与原文。预览使用临时模拟的随机 ID 并明确标注；实际请求使用当前会话自己的表。预览不保存、不写入映射表。
- **导入导出**：「敏感词与规则」分组顶部提供「导出 / 导入」按钮。导出会以 JSON 文件下载当前编辑器中的敏感词、规则（含启用状态、名称、flags、捕获组、优先级、排除项）和 `exampleRule`；导出前会校验所有规则，存在无效规则时会报错并阻止下载。导入读取同一格式的 `.json` 文件（限制 2 MB / 10000 个敏感词 / 5000 条规则），校验后先显示确认提示（说明已有会话中已保护的值继续使用原 ID、已发送消息为缓存稳定保持不变、新消息使用导入后的规则），确认后通过 `mutate` 一次性写入 `sensitiveWords`、`rules` 和（若文件包含）`exampleRule`；取消则不修改配置。导入是替换而不是合并；`caseSensitive`、`enabled`、vault 映射表不在导入导出范围内。旧会话中已保护的原文不会因为从词库/规则中移除而失效；新增规则只作用于尚未发送的新内容。
- **自动发现**：独立分组位于「敏感词与规则」与「系统提示词」之间，包含「从模型报错自动发现敏感词」开关（`discoveryEnabled`，即时保存并生效）、「提取关键词模型供应商」与「提取关键词模型」两个紧凑两栏原生 `Input` 行（分别写入 `discoveryProvider` / `discoveryModel`；留空表示自动，失焦或按 Enter 保存并 trim，Esc 还原为已保存值，含控制字符时拒绝写入并在行内显示错误、聚焦清除错误，保存中禁用）、「审阅用系统提示词」编辑器（`discoverySystemPrompt`，使用 `InlineEditor`，初始显示当前生效文本——自定义内容或内置默认；`Enter` 保存、`Shift+Enter` 换行、`Esc` 还原为已保存值；「保存审阅提示词」写入自定义文本，「恢复默认审阅提示词」恢复内置默认；留空或与内置默认相同会 unset 该字段，自定义文本按 trim 后的内容原样保存；只读时显示为只读段落、按钮禁用，保存期间按钮禁用；被用户层覆盖时显示「已覆盖」标签）、「自定义模型报错关键词」列表（每项一个单行 `Input` + 删除按钮，标题栏提供「添加关键词」；修改在停止输入约 700ms 后或失焦/按 Enter 时自动写入 `discoveryErrorKeywords`；保存时 trim、忽略空项并去重；无记录时显示空状态）与「自动发现的敏感词（待人工核查）」槽位（`discoveredWords`，记录数、只读词文本、逐条「移除记录」与「清空记录」，通过 `mutate` 的路径操作写入，`mutate` 不可用时退回 `form.set`；只读时所有控件禁用，核查槽位本身不渲染输入框，关键词列表在只读时显示为禁用输入框）。主机发现新词后配置快照会更新：无本地未保存编辑时直接采用新列表；若用户正在编辑敏感词草稿，则把主机新增的词追加到草稿中，避免草稿自动保存覆盖自动发现的结果。移除记录/清空只影响核查槽位，不会把词从 `sensitiveWords` 删除。
- **系统提示词**：独立分组，包含「向系统提示添加 ID 使用说明」开关（`addGuidance`，修改后重启插件）和「注入的系统提示词」编辑器（`guidanceText`）。编辑器使用 DSH 的 `InlineEditor` 多行文本框，初始显示当前生效文本（自定义内容，或内置默认提示词）；`Enter` 保存、`Shift+Enter` 换行、`Esc` 还原为已保存值；「保存提示词」按钮写入自定义文本，「恢复默认」清空自定义并恢复内置默认。留空或内容与内置默认相同都会 unset `guidanceText`，之后内置默认更新会自动跟随；自定义文本会原样注入（不进行变量插值），仅对开启过滤的会话生效。任何改动都在下一条模型请求生效，无需重启。
- **存储与集成**：持久化映射与开关、`/filter` 命令、映射文件路径、会话/工作区状态文件路径。映射文件路径与状态文件路径是紧凑的两栏原生 `Input` 行（输入框宽 320px、最大占行宽 55%），失焦或按 Enter 自动保存（首尾空白会 trim；留空即恢复默认并 unset 用户层），Esc 还原为当前已保存值并清除校验错误；包含控制字符的草稿不会写入，而是在输入框下方显示行内错误与红色边框，聚焦时清除错误；保存进行中路径输入框暂时禁用。开关与规则编辑器继续使用 DSH 的 `Switch`、`Button`、`Input` 等 primitive。

`enabled`、`exampleRule`、`caseSensitive`、`sensitiveWords`、`rules`、`discoveryEnabled`、`discoveryProvider`、`discoveryModel`、`discoveryErrorKeywords`、`discoverySystemPrompt`、`discoveredWords`、`guidanceText` 是 `.volatile()` 字段，修改后会立即生效（下一条模型请求中尚未发送的新内容使用新规则/新提示词，无需重启；已发送内容由缓存稳定记忆保持原样，旧会话中已保护值继续按原 ID 保护）。`persist`、`vaultPath`、`statePath`、`registerCommand`、`addGuidance` 修改后会由 DSH 自动重启插件。配置通过 profile 的配置编辑器持久化，不写入插件自己的状态文件；`/filter` 的会话/工作区覆盖仍保存在 `state.json` 中。开关、敏感词、提示词、路径与规则各自独立保存：开关即时写入；敏感词在停止输入约 700ms 或失焦时写入；提示词通过「保存提示词」/`Enter` 写入；路径在失焦或按 Enter 时写入（路径会重启插件）；规则由「保存规则」写入，保存前逐字段校验；自动发现的供应商/模型在失焦或按 Enter 时写入，报错关键词在停止输入约 700ms 或失焦/按 Enter 时写入，审阅用系统提示词通过「保存审阅提示词」/Enter 写入（留空或与内置默认一致时恢复默认）；自动发现的新词由主机在审阅完成后直接合并写回，核查槽位的移除/清空即时写入。界面底部没有手动保存按钮。

该界面依赖 DSH 内置的 `configForms` 服务（设置 UI 提供）；如果部署中没有该服务，配置卡片和设置页入口会自动隐藏，插件仍可通过配置文件与 `/filter` 使用。

## 配置示例

在 profile 的 patch 层覆盖 `dsh-filterer` 行的 `config`：

```yaml
- id: dsh-filterer
  name: dsh-filterer
  config:
    enabled: false         # 全局默认关闭；用 /filter 按会话/工作区开启
    exampleRule: false     # true 仅启用示例占位符规则 EXAMPLE_SECRET_<字母数字>
    caseSensitive: true
    sensitiveWords:
      - 内部项目代号
    rules:
      - id: employee-id
        enabled: true
        name: employee-id
        pattern: 'EMP-\d{6}'
        flags: g
        group: 0
      - id: secret-code
        enabled: true
        name: secret-code
        pattern: 'CODE: ([A-Z0-9]{6})'
        group: 1
        exclude: ['PUBLIC']
    discoveryEnabled: true
    discoveryProvider: ''      # 提取关键词的供应商路由；留空自动检测 xAI/Grok 路由
    discoveryModel: ''         # 提取关键词的模型；留空自动选择
    discoveryErrorKeywords: [] # 自定义模型报错关键词（不区分大小写子串，叠加内置识别）
    discoverySystemPrompt: ''   # 审阅用系统提示词；留空使用内置默认
    discoveredWords: []        # 自动发现记录（待人工核查）；通常无需手写
    persist: true
    registerCommand: true
    addGuidance: true
    guidanceText: ''       # 留空使用内置提示词；填写后替换内置内容
```

| 字段 | 默认 | 说明 |
|---|---|---|
| `enabled` | `false` | 全局默认开关；仍可被会话/工作区覆盖 |
| `exampleRule` | `false` | 是否启用唯一的示例占位符规则（不包含任何真实敏感值检测） |
| `caseSensitive` | `true` | 字面敏感词是否区分大小写（默认开启） |
| `sensitiveWords` | `[]` | 字面敏感词，应用到所有内容字段 |
| `rules` | `[]` | 自定义正则规则，字段：`id`、`enabled`、`name`、`pattern`、`flags`、`group`、`priority`、`exclude` |
| `discoveryEnabled` | `true` | 存在可用提取模型且模型请求触发内容安全拒答时，把重新脱敏后的请求交给提取模型审阅并补充敏感词；关闭后不监测、不调用提取模型 |
| `discoveryProvider` | `''` | 提取关键词的模型供应商路由（如 `xai`、`scnet` 或自定义网关）；留空自动检测 xAI/Grok 路由，指定的路由必须已注册，否则暂停发现且不回退 |
| `discoveryModel` | `''` | 提取关键词的模型 ID；留空时：触发请求的供应商与提取供应商一致则沿用触发模型，否则优先 grok 模型，再否则该供应商首个可用模型；填写后原样使用 |
| `discoveryErrorKeywords` | `[]` | 自定义模型报错关键词，追加在内置拒答识别之上；不区分大小写按子串匹配错误消息与错误码，只作用于错误结束或抛出的错误 |
| `discoverySystemPrompt` | `''` | 审阅调用的系统提示词；留空或与内置默认一致时使用内置审阅指令，填写其他文本则原样替换（不插值，仅 trim）；原样发送给提取供应商，不经过脱敏 |
| `discoveredWords` | `[]` | 自动发现流程新增的词，单独记录供人工核查；移除记录不会从 `sensitiveWords` 删除词，也不解除会话粘性保护 |
| `persist` | `true` | 是否持久化 ID 映射与会话/工作区开关 |
| `vaultPath` | profile 数据目录下 `vault.json` | 自定义会话映射表文件路径 |
| `statePath` | profile 数据目录下 `state.json` | 自定义会话/工作区开关状态文件路径 |
| `registerCommand` | `true` | 是否注册 `/filter` |
| `addGuidance` | `true` | 是否允许在开启过滤的会话中向系统提示添加“原样复用代表受保护真实值的 PUA ID”的说明 |
| `guidanceText` | `''` | 可选的系统提示词自定义文本；留空使用内置默认值，仅对开启过滤的会话注入，修改后立即生效 |

profile 数据目录优先取 `$DSH_PROFILE_DIR`，否则取 `$DSH_HOME`，再否则 `~/.dsh/dsh-filterer/`。它位于工作区之外。

更详细的实现与安全边界见 [docs/DETAIL.md](docs/DETAIL.md)。

## 开发与构建（TypeScript + esbuild）

源码使用 TypeScript 编写，由 esbuild 输出到 `dist/`：

- `src/index.ts`、`src/lib/*.ts`、`src/client/index.ts`：TypeScript 源码（`strict` 类型检查）。
- `scripts/build.mjs`：esbuild 构建脚本，清理并重建 `dist/`，输出 ESM + sourcemap。
- `dist/`：构建产物；`package.json` 的 `exports["."]` 指向 `dist/index.js`，`exports["./client"]` 指向 `dist/client.js`；DSH 加载的是构建后的 JS。
- `test/*.test.mjs`：回归测试，导入 `dist/` 下的构建产物。

```sh
npm install          # 安装 typescript、esbuild、@types/node 等开发依赖
npm run typecheck    # tsc --noEmit（strict）
npm run build        # esbuild: src/**/*.ts -> dist/**/*.js
npm test             # 先构建，再运行 103 项回归测试
```

`npm pack` 前会通过 `prepack` 自动执行构建；工作区中已保留一份构建好的 `dist/`，直接以 link 方式安装到 profile 即可加载。修改 `src/` 后请重新执行 `npm run build`（或 `npm test`）。

103 项测试覆盖：字面词/大小写、短词 `ass` 嵌入长词 `assistant`/`class` 时的子串替换与整词正则对照、默认无内置检测规则、唯一示例规则、自定义正则与优先级、禁用规则不参与匹配、多行值、已有 PUA ID 不被二次包装、相邻 ID/文本的边界还原、根会话表解析（父子链/缺失父会话/环）、主代理-fork-子代理共享同一张表、跨表还原、持久化与损坏 vault、随机 PUA ID 与长度选择、表满后的 PUA 转义代数、旧格式与非 PUA ID 被拒绝、路径不做专用替换（仅规则命中才替换）、请求内容字段统一脱敏、结构字段保持不变、请求深拷贝脱敏、工具调用 JSON 转义、跨分片响应还原（含逐字符拆分与溢出代数）、会话/工作区开关优先级与持久化、默认关闭后按工作区 opt-in、真实 Cordis 服务上下文下的传输代理端到端往返、volatile 配置热更新（含自定义提示词）、会话粘性保护（规则移除后仍按原 ID 保护、正则捕获与多行值、当前规则部分重叠不拆开旧值、更宽规则可完整覆盖、跨会话隔离）、已发送消息/系统文本/工具稳定与内容变化重新脱敏、缓存记忆签名与 LRU、Config 导出、规则 ID/启用开关与编辑器行数据、引导词仅在开启过滤的会话注入、默认提示词将 ID 定义为真实值别名并按字符模式识别、覆盖条件仅限会改动 ID 本身的指令、自定义提示词原样注入与空值回退内置默认、敏感词与规则 JSON 导出（去重、校验）、导入（确认替换、规则 ID 冲突处理、非法文件拒绝），以及自动发现（拒答文案识别与误报排除：`content_filter`、策略/安全/审核措辞、`data_inspection_failed` 与 “inappropriate/sensitive content” 等审核文案、中文审核提示、`ECONNREFUSED`、`max_output_tokens`、普通文本中出现关键词、普通 `INVALID_REQUEST`；`finish` 错误/异常/非拒答信号，含 `data_inspection_failed` 错误体经 `finish` 错误与抛错两种投递触发发现并写回；xAI 路由检测含内置 `xai`、自定义 Grok 网关与原始适配器表回退；内容视图剔除 `replayState`/`sessionId` 与提示词契约；内部审阅调用带标记并旁路脱敏且不递归；严格 JSON/代码块/包裹文字/裸数组解析与 PUA、控制字符、超长、非字符串过滤及数量上限；与 `sensitiveWords`/`discoveredWords` 两槽位精确去重合并；仅在存在可用提取模型且 `discoveryEnabled` 开启时触发（未接入 xAI 且未指定供应商不触发，指定未注册供应商不回退）；关闭过滤的会话仍以脱敏版本审阅；同一请求只审阅一次且新增词后不重复、新请求再次审阅；跨供应商触发时选择 xAI 路由首个 grok 模型与自定义路由沿用触发模型；限流等可重试失败与审阅自身被拒答的不可重试失败；空响应/非法 JSON 不重试、关键词为空不写回；并发配置合并保留同时发生的用户修改、写回失败与缺少配置编辑器时重试、无 `sessionId` 请求仍脱敏审阅；`RefusalDiscovery` 排队与卸载中止；自定义审阅系统提示词（内置默认/自定义/空白回退、经 `system` 发送、自定义文本含敏感词仍旁路不脱敏、用户消息只含拒绝原因与脱敏请求、配置校验）；提取供应商/模型配置（显式供应商无需 xAI、显式模型优先、空模型沿用触发模型或首个 grok 模型、未知供应商不回退 xAI）；自定义模型报错关键词（不区分大小写子串匹配消息与错误码、叠加内置识别、可显式纳入 ECONNREFUSED、不作用于 stop/max-tokens、端到端触发与对照组）），以及客户端配置卡片/设置页注册、统一设置页排版与布局 CSS 白名单/作用域/配色契约、敏感词/路径自动保存（失焦、Enter、Esc 还原、留空 unset、控制字符行内校验/聚焦清除错误/保存中禁用、重置）、敏感词搜索（大小写不敏感子串、trim、清除按钮与 Esc、无匹配空状态、编辑中的行保留显示、隐藏草稿仍参与保存/导出）、敏感词分页（每页 10 项、上一页/下一页与页码、行索引映射、删除后页越界回退、新增清空搜索并跳到新行所在页、重置/导入后回到第一页）、自动发现开关保存与人工核查槽位（记录数、逐条移除的路径操作与降级写入、清空记录、空状态、只读禁用且不渲染输入框）、自动发现供应商/模型输入与自定义报错关键词列表（失焦/Enter 保存并 trim、Esc 还原、控制字符行内校验、关键词增删改与空状态、只读禁用）、审阅系统提示词编辑（保存、Esc 还原、恢复默认、与内置默认相同即清除自定义、只读展示、Overridden 标记）、系统提示词编辑/保存/Esc 还原/恢复默认/只读展示、开关保存反馈、只读/加载/不可用状态、规则增删改查/排序/两步撤销、预览（含随机 PUA 模拟 ID、多行拆分、示例规则命中与清除）与校验。
