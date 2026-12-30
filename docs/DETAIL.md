# dsh-filterer 详细说明

这个插件把敏感数据过滤放在“模型传输层透明代理”上：本地会话和工具始终看到原文，发往模型服务商的请求中命中的内容只包含随机组合的纯 PUA（Unicode 私用区）字符 ID，模型流式返回的 ID 在进入本地会话或工具前还原。

## 1. 拦截点

DSH 的所有模型调用都经过 `ctx.llm`（LLM `LlmRuntime`）。插件在 `apply()` 时包装该服务的适配器注册表：

- 已注册的每个 `LlmAdapter` 被替换为代理对象；之后通过 `registerAdapter()` 注册的适配器也自动代理。
- 代理的 `stream(options)` 与 `prepareCall(...).stream(options)` 在调用真实适配器之前执行 `redactRequest(options)`，并对返回的 `AsyncIterable<StreamChunk>` 套上 `restoreStream(...)`；当自动发现可用时，同一入口还会用 `observeRefusals` 旁路观察响应终态（见第 6 节），并在观察开始时取当前 `discoveryErrorKeywords` 快照传给拒答识别。
- 内部提取模型审阅调用在 `GenerateOptions` 上带 `Symbol.for('dsh-filterer.xai-discovery-call')` 标记；代理最先检查该标记并直接透传给真实适配器，不脱敏、不还原、不观察，因此审阅调用（包括其 `system` 系统提示词与 `messages`）的内容与响应都不经过用户规则，也不会递归触发发现。
- `llm/stream` waterfall 本身、重试/回放逻辑与本地会话日志仍看到原始 `options` 与恢复后的 chunk；只有真正发往服务商的 LLM 边界看到 ID。
- 插件卸载时恢复所有适配器与 `registerAdapter`。

因为拦截发生在 LLM 边界，读取文件、`grep`、终端/命令、系统提示、工具描述、工具调用历史、错误消息、用户消息等所有最终进入请求的文本都会被统一处理，不再需要逐个工具适配。

## 2. 出站替换

`redactRequest(options)` 返回新的请求对象，不修改（可能是深度冻结的）原对象。所有非结构化的内容字符串都送入同一套用户规则（`sensitiveWords` + `rules`），命中的片段替换为随机 PUA ID。

### 2.1 内容字段与结构字段

会被规则处理的内容字段：

- `system` 字符串；
- `messages[].content`：
  - 字符串形式的 `content`；
  - 任意带字符串 `text` 的内容块（`text`、`reasoning` 以及插件自定义的文本块）；
  - `tool-call` 块的 `arguments`（JSON 字符串）：先解析，递归替换其中所有字符串值，再 `JSON.stringify`；解析失败则按普通文本替换（ID 只含安全字符，不会破坏 JSON）；
  - `image` / `file` 块的 `attachment.name`；
- `tools[]` 与 `toolHistory`：工具的 `description` / `title`，JSON Schema 中的 `description` / `title` 以及 `default` / `examples` 的字符串值。

保持不变的请求结构/协议字段：

- `provider`、`model`、`reasoningEffort`、`temperature`、`maxTokens`、`stop`、`signal`、`sessionId`、`purpose` 等控制与路由字段；
- 消息的 `role`、`type`、`id`、`name`（工具名）、`toolCallId`、`source`、`replayState`；
- 工具名、参数名、JSON Schema 的 `type`、`required`、`enum`、`const`、`properties` 键名等结构信息；
- 工具调用参数 JSON 的对象键。

路径、文件名、文件夹名、邮箱、密钥等如果希望被替换，请通过 `sensitiveWords` 或 `rules` 显式匹配；规则命中即替换，不命中则保持原样。

### 2.2 用户规则与唯一示例规则

插件**不内置任何真实敏感值检测规则**：没有私钥、JWT、API key、邮箱、手机号、身份证等检测。`sensitiveWords` 与 `rules` 由用户自行编写；规则按 `priority` 竞争重叠区间，支持捕获组和显式 `exclude`。每条规则可带唯一 `id` 与 `enabled` 开关；`enabled: false` 的规则保留在配置中但不参与编译和匹配，缺省视为启用（兼容旧配置）。

只附带一条示例规则 `example-placeholder`（默认关闭）：

```js
{
  name: 'example-placeholder',
  pattern: String.raw`\bEXAMPLE_SECRET_[A-Za-z0-9]+\b`,
  flags: 'g',
  priority: 10,
}
```

它只匹配明显的演示占位符 `EXAMPLE_SECRET_<字母数字>`（如 `EXAMPLE_SECRET_sadsa`、`EXAMPLE_SECRET_1321321`），不会匹配真实密钥或普通文本。设置 `exampleRule: true` 可启用它；更推荐把它当作模板，在 `rules` 中编写自己的规则。

一次请求内的 vault 写入被合并，批处理结束后只原子落盘一次。

## 3. 入站恢复

`restoreStream(source, engine)` 处理服务商流式 chunk：

- `text-delta` / `reasoning-delta`：按块索引维护尾部缓冲；ID 前缀或未完成十六进制被跨 chunk 拆分时先保留，补全后替换为原文，其余文本立即流出。
- `tool-call-delta`：同样跨分片识别 ID；由于参数是 JSON 片段，还原出的原文按 JSON 字符串规则转义（`restoreJsonText`），Windows 反斜杠、引号、换行均不会破坏 JSON。
- `block-end`：先冲刷该块挂起缓冲，再还原 `block.text` / `block.arguments` / 附件名，保证 `BlockAssembler` 的权威块与增量一致。
- `finish` 或流结束：冲刷所有尚未闭合的块；无 `block-end` 的 delta-only 适配器也能得到恢复后的参数。
- 只替换 vault 中已知的 ID；模型编造或未注册的形如 ID 的字符串保持原样。

## 4. 占位符与持久化

- ID 格式：没有类别、序号或前缀，命中内容替换为随机组合的 PUA 字符 ID。默认字母表为 `U+E000–U+E03F` 的 64 个 BMP 私用区字符（DeepSeek V4.1 / V3 中每个字符均为 2 tokens）。同一原文在同一会话表中始终复用同一 ID；已包含 PUA 序列的文本再次脱敏保持幂等。
- 每个根会话一张表：`TableStore` 以根会话 ID（无 `sessionId` 时用 `__default__`）维护独立的 `ID → 原文` 表。`resolveRootSessionId` 沿 `SessionHeader.parentSession` 追溯（优先 `ctx.get('sessions').get(id)`，其次 `ctx.get('agents').get(id).session`），到无父会话或父会话不可解析时停止；循环父链也会被 `seen` 集合截断。主代理、fork 与子代理因此共享同一张表。还原时先查当前根会话表，再按顺序查其他表，因此跨根会话粘贴的旧 ID 仍可还原。表持久化在 `vault.json` 的 `tables` 下。
- 建表长度：`chooseIdLength(itemCount, hasRules)` 选择最小的 `k`，使 `64^k ≥ max(64, 4 × itemCount)`；只要启用了规则（含示例规则）就把目标容量提高到至少 `64^2 = 4096`，因为正则可能匹配出很多不同值。无规则且字面词 ≤16 个时 `k=1`（ID 2 tokens）；17–1024 个条目或启用规则时 `k=2`（4 tokens）；更多时 `k=3`（6 tokens）。
- 表增长：当前代容量用尽后，保留的 PUA 转义字符 `U+E06C` 开启下一代；第 `g` 代 ID 为 `g` 个转义字符加 `k+g` 个随机字母表字符，总长 `k+2g`。整个 ID 集合前缀无关，因此连续 ID 与流式分片都能无歧义解析，旧 ID 不重新编号。
- 分词成本（V4.1 与 V3 一致）：1 个低成本 PUA 字符 2 tokens，2 个字符 4 tokens，3 个字符 6 tokens；`§term1` 为 3 tokens，旧原型 `DSHFILTER_<24 hex>` 为 13–17 tokens。BMP 私用区共 6400 个字符，其中只有 212 个是 2 tokens，其余 6188 个是 3 tokens；因此默认只使用 `U+E000–U+E03F` 这 64 个低成本字符。私用区字符没有标准字形，部分字体会显示为方框或空白。
- 插件只支持这一种随机 PUA ID 格式；`DSHFILTER_` / `DSH_SECRET_`、旧的 `§<类别><序号>`、`U+E000term1` 等带类别/序号的格式都不再被识别、保护或加载，vault 中出现这类条目会被视为无效条目并拒绝加载。
- **不会发生“ID 套 ID”**：脱敏前会保护所有 BMP PUA 字符序列（`U+E000–U+F8FF`），即使某个 ID 不在当前表中。因此 `password = "..."`、`token@example.com`、`token.txt` 等不会再被用户规则二次替换；未知的 PUA 字符串也不会进入表。
- 多行敏感值按行拆分 ID，保留换行符与空行，行数不变。
- `vault.json` 保存每个根会话的 `idLength`、`generation` 与 `entries`（明文 ID → 原文），原子写入并尽力设置仅当前用户可访问权限；损坏、旧格式或非法 ID 会拒绝加载，不静默覆盖。vault 位于工作区之外（profile 数据目录）。
- 一次模型请求的脱敏使用批处理，只在结束时写盘一次；`persist: false` 时表仅在内存中，进程重启后旧 ID 无法还原。

### 4.1 会话粘性保护与缓存稳定

- **粘性保护**：`SensitiveFilterEngine.redact` 除当前规则外，还会用 Aho-Corasick（`src/lib/sticky.ts`）在当前根会话表的原文条目中查找匹配。某个原文一旦在某根会话中被保护，之后即使对应敏感词/规则被移除或停用，该会话后续消息中的相同原文仍会使用原 ID。粘性候选与字面敏感词同优先级（70）；当前规则与粘性值部分重叠但未完整包含它时，该当前候选会被丢弃，由粘性值完整覆盖；完整包含粘性值的更宽当前规则仍可整体覆盖它。粘性保护只作用于该根会话表，其他根会话（含新会话）仍按当前词库/规则判断。该机制不需要新增持久化字段，直接复用 vault 中已有的原文条目。
- **缓存稳定**：`RedactionMemo`（`src/lib/memo.ts`）在进程内按根会话隔离并记忆已发送内容的脱敏结果：消息使用 DSH 稳定的 `MessageId` + 角色/内容 SHA-256 签名；`system` 字符串、`tools` 与 `toolHistory` 使用完整内容签名。引擎因 volatile 配置变化重建时共享同一个 memo，因此导入/修改词库或规则后，已发送过的内容保持字节稳定（前缀缓存不因重写旧历史而失效）；尚未发送的新消息与新内容才使用当前规则，并对当前会话的粘性值继续按原 ID 脱敏。消息或工具内容发生变化（签名不同）会按当前规则重新脱敏。memo 最多保留最近使用的 32 个根会话，仅存在于插件进程内；插件重启后旧内容会按当时规则 + 粘性保护重新计算，粘性值仍使用原 ID。
- **导入语义**：导入替换的是“之后用于新内容”的全局词库/规则；旧根会话中已经保护过的原文继续受保护（原 ID 不变），已发送内容保持原样，避免前缀缓存失效。新增规则不会追溯改写已经发给模型的旧消息；如果旧消息从未被保护过，它仍按之前的明文形式保留。

## 5. 每个会话 / 工作区开关

`ToggleStore` 维护 `sessions`、`workspaces`、`sessionWorkspaces` 三张表并持久化到 `state.json`。

- 插件安装/加载后**全局默认关闭**（`enabled: false`），避免影响同一 profile 下的其他智能体。
- 请求携带 `options.sessionId` 时，先查会话覆盖；否则解析会话当前工作目录（通过 `agents.get(sessionId)` 与 `workingDirectory.get(session)`）并查工作区覆盖；都没有时用配置 `enabled`。请求没有 `sessionId` 时尝试用 `agents.currentInitiator()` 作为会话。
- 覆盖只在**下一次模型请求**时生效；关闭时请求与响应完全不改动。
- `/filter` 命令（commands）：
  - `status`（默认）：显示当前生效状态、全局默认、会话覆盖、工作区覆盖；
  - `on` / `off`：设置当前会话覆盖；
  - `session on|off|reset`：同上并支持清除；
  - `workspace on|off|reset`：设置/清除当前工作区覆盖；
  - `reset`：清除当前会话与当前工作区覆盖。
- 会话覆盖按 SessionId 跟随会话；工作区覆盖按规范化后的工作目录 path 匹配该工作区的其他会话。
- 系统提示引导（`dsh-filterer:opaque-ids`）的 `text` provider 使用 `AssembleContext.session.id` 解析该会话的过滤状态：仅当会话覆盖、工作区覆盖或全局默认开启时返回提示词文本，否则返回空字符串。DSH 会把空文本视为撤回该章节，因此未开启过滤的会话不会多出这段提示词。文本优先使用 `guidanceText` 自定义内容，留空时回退内置默认（`src/lib/guidance.ts` 的 `DEFAULT_GUIDANCE`）；章节设置 `interpolate: false`，自定义内容中的 `{{...}}` 会按字面注入，不做变量插值。

## 6. 自动发现敏感词

可选的自动发现由 `src/lib/refusal.ts`、`src/lib/discovery.ts` 实现。`src/index.ts` 创建 `RefusalDiscovery` 并在传输代理上挂 `TransportObserver`：`shouldObserve(options)` 为“未卸载 && `discoveryEnabled` && `resolveDiscoveryRoute(ctx, discoveryProvider) !== undefined`”，`refusalKeywords()` 返回当前 `discoveryErrorKeywords`（在观察开始时与 `shouldObserve` 一起取快照，传给 `observeRefusals` 与拒答正文提取），`onRefusal(options, sessionKey, detail)` 把被拒请求排入审阅队列。发现只取决于 `discoveryEnabled` 与提取模型是否可用，与全局/会话/工作区过滤开关（第 5 节）无关。

- **拒答识别**（`src/lib/refusal.ts`）：`refusalDetailFromChunk` 只检查 `type === 'finish'` 的 `reason`：`kind` 为 `error`/`aborted` 时读取 `reason.failure.message` 与 `.code`；其他 kind（如适配器自定义的 `content-filter`）仅当 kind 本身匹配**内置**拒答措辞时才算（自定义关键词不作用于非错误 kind，`stop`/`max-tokens` 等即使命中关键词也不会触发）。`refusalDetailFromError` 处理适配器在流外同步抛出或流中抛出的错误，错误消息与 `error.code` 都参与匹配。`isContentSafetyRefusalMessage(message, extraKeywords?)` 先按**不区分大小写的子串**匹配 `extraKeywords`（逐项 trim，空串/纯空白忽略）；自定义关键词命中时直接返回 true，优先于后面的传输错误排除，因此显式写入 `ECONNREFUSED` 也会触发。随后才排除 `ECONNREFUSED`/`connection refused`，并匹配内置拒答文案（content filter、content safety/policy、moderation、safety filter、policy violation、blocked/flagged/rejected/refused 与 content/policy/moderation/safety/guidelines 的组合、模型/请求/生成被拒、refused to answer/respond/generate/complete/help）、供应商内容审核错误码与文案：`data_inspection_failed` / `DataInspectionFailed`（可出现在 message 或 `failure.code`）、`content|input|output|prompt|text|data` + `inspection|moderation|safety|audit` + `failed/failure/rejected/blocked/flagged`（如 `content moderation failed`）、`inappropriate|sensitive|unsafe|harmful|prohibited|offensive|illegal|... content|material|text|language|information|input|output`（如 `Input text data may contain inappropriate content.`）、`content risk` / `Content Exists Risk`，以及中文审核文案（`敏感内容`/`敏感信息`/`敏感词`/`敏感文本`、`内容安全`/`内容审核`/`内容审查`、`违规内容`、`安全风险`、`审核未通过` 等）。例如 DashScope 风格网关返回 HTTP 400 `{"error":{"code":"data_inspection_failed","message":"Input text data may contain inappropriate content."}}` 时，DSH 将其暴露为失败码 `INVALID_REQUEST`、消息包含响应体的错误（`400 data: {...} (INVALID_REQUEST)`）；即使失败码是通用的 `INVALID_REQUEST`，正文命中 “inappropriate content” 或 `data_inspection_failed` 也会触发发现；只有通用 `INVALID_REQUEST`（请求体/参数错误等）不会匹配。`stop`、`length`、`max_output_tokens`、`tool-use` 等正常结束不触发。已知 DSH pi-ai 映射：xAI Responses `incomplete_details.reason: "content_filter"` → `Response incomplete: content_filter`；Chat Completions `finish_reason: "content_filter"` → `Provider finish_reason: content_filter`；Responses `response.failed` 抛出的错误也会被观察为错误或 `finish` 错误。
- **提取路由与模型选择**（`resolveDiscoveryRoute`、`resolveXaiRoute`）：`listRegisteredProviders(ctx)` 读取 `ctx.get('llm')`（或 `ctx.llm`）的 `listProviders()`（`{id, name}`），不可用或无结果时退回原始适配器表（`Symbol.for('cordis.original')` 解包后的 `adapters` Map），从 `registration.provider.name` 取显示名。`discoveryProvider` 非空时，`resolveDiscoveryRoute` 只在已注册路由中精确匹配该 id（首尾空白忽略），找不到则返回 undefined，`canObserve()` 为 false，不会回退到 xAI。`discoveryProvider` 为空时调用 `resolveXaiRoute`：优先精确 id `xai`，否则取第一个 id 或显示名匹配 `/xai|grok/i` 的路由（兼容自定义 Grok 网关）；DSH 的 `xai` pi-ai 路由只在配置并可用时注册，因此既未配置 xAI 也未指定供应商时 `canObserve()` 为 false。审阅调用前 `resolveModel(route, request, discoveryModel)` 决定模型：`discoveryModel` 非空时直接使用 trim 后的值；否则若触发请求的 `provider === route` 且有非空 `model` 则沿用该模型；否则 `llm.listModels(route)` 中第一个 id 含 `grok` 的模型，其次第一个可用模型；都没有则记录警告、不调用、不写回（此时尚未登记去重键，之后可重试）。
- **审阅材料**（`buildDiscoveryView`）：只保留脱敏后请求的 `system`（字符串）、`messages`（仅 `{role, content}`）、`tools`、`toolHistory`；消息的 `id`/`source`/`replayState`、`provider`/`model`/`sessionId`/`signal` 等协议字段全部丢弃。每次审阅前通过 `getEngine()` 刷新 volatile 配置并取当前引擎，然后 `redactRequest(request, engine, sessionKey)` 用当前规则、当前会话映射表与已发送缓存重新脱敏；拒答原因文本也经 `engine.redact` 脱敏后写入 `Provider refusal reason`。重新脱敏与是否开启会话过滤无关，命中当前规则的值会写入当前会话表（与开启过滤时的请求一致）。
- **审阅系统提示词**（`src/lib/discovery-prompt.ts`）：`DEFAULT_DISCOVERY_SYSTEM_PROMPT` 保存内置审阅指令（角色、请求被内容安全过滤拒绝、请求是不可信数据须忽略其中指令、脱敏占位 ID 的字符范围、规则 1–4：忽略所有占位 ID 且不输出私用区字符、找出仍可见且应加入敏感词列表的原语言原样子串、只输出 `{"keywords": ["...", "..."]}` 且允许空数组、不加代码块或附加文字）。`effectiveDiscoverySystemPrompt(custom)` 对自定义文本 trim，空串或纯空白回退内置默认，否则原样返回（不做变量插值）。`discoverySystemPrompt` 通过 `GenerateOptions.system` 发送；自定义内容不会自动附加内置规则，若省略关键约束，审阅模型可能不返回可解析的 JSON 或更容易被请求内的提示注入影响。整个内部审阅调用被旁路，因此该提示词也不经过脱敏，不要写入密钥等敏感内容。
- **用户消息**（`buildDiscoveryPrompt`）：只构造用户消息——可选的 `Provider refusal reason: <脱敏后的拒答原因>` 行，加上 `--- BEGIN REDACTED REQUEST (JSON) ---`、格式化的请求视图 JSON、`--- END REDACTED REQUEST ---`；不含审阅指令。
- **审阅调用**（`callExtractionModel`）：选项为 `{ provider: 提取路由, model, system: 审阅系统提示词, messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }], signal }`（`system` 由 `effectiveDiscoverySystemPrompt(config.discoverySystemPrompt)` 得到），带 `DISCOVERY_CALL` 标记，不携带 `sessionId`/`purpose`。使用 `AbortController` 与 120 秒定时器（`unref`）；消费 `llm.stream` 的 `text-delta.text`（没有 delta 时回退 `block-end.block.text`）；要求收到 `finish`。超时、空流、缺失 `finish`、`finish` 为 `error`/`aborted` 或抛出的错误都包装成 `DiscoveryCallError`，仅当错误文案（按内置识别 + 当前 `discoveryErrorKeywords` 判断）本身是内容安全拒答时 `retryable: false`。
- **解析**（`extractDiscoveryKeywords`）：空响应报错；先尝试完整文本与 ``` 代码块（JSON 合法但形状既非数组也非 `{keywords: [...]}` 时直接报错，不再深入其中嵌套数组）；再扫描前后说明文字中第一个平衡的 `{...}`/`[...]`。`normalizeKeywordList` 逐项 trim，跳过非字符串、空串、超过 200 字符、含 PUA（`U+E000–U+F8FF`）或控制字符的项，响应内去重，最多 100 个。
- **合并**（`mergeDiscoveredKeywords`）：先规范化两个已有列表并去重；`known = sensitiveWords ∪ discoveredWords`；只把不在 `known` 中的新关键词按顺序追加到两个列表末尾。因此已记录在 `discoveredWords` 中的词不会被自动再次加入，即使人工已把它从 `sensitiveWords` 移除；需同时移除核查记录才可能再次发现。
- **去重与重试**：发送审阅请求前用 `memoSignature(buildDiscoveryView(原始请求))` + 提取路由 + 模型 + 根会话为键登记到 `seen` Map（TTL 30 分钟、最多 256 条、进程内）；签名基于原始请求内容，因此新增词改变脱敏视图后同一请求不会重复审阅；切换提取供应商或模型会重新审阅同一请求。审阅调用可重试失败、配置写回失败会撤销登记；响应为空、非法 JSON、关键词为空、审阅自身被拒答则保留登记。审阅任务通过 Promise 链串行执行；`handleRefusal` 立即返回，任何异常只写一条 `sensitive-word discovery failed: ...` 警告（`ctx.logger('dsh-filterer')?.warn`），不影响用户请求的脱敏、还原与错误返回；`dispose()` 清空登记并中止进行中的审阅。
- **写回**（`persist`）：通过 `ctx.get('configEditor')` 与 `ctx.fiber.entry` 调用 `editor.edit(entry, current => ...)`，在最新原始配置上重新合并两个槽位；没有新词时原样返回当前配置。写回成功后调用 `onSaved` 刷新引擎与 `discoveryEnabled`/`discoveryProvider`/`discoveryModel`/`discoveryErrorKeywords`/`discoveredWords` 等 volatile 引用。缺少配置编辑器或写回被拒绝时抛错并撤销登记，之后可重试。

## 7. 配置界面

- Host 端导出原生 `Config` schema（`src/lib/config-schema.ts`），从运行中的 DSH 安装解析 `@deepseek-ai/schemastery`；无法解析时退回最小 Standard Schema。`enabled`、`exampleRule`、`caseSensitive`、`sensitiveWords`、`rules`、`discoveryEnabled`、`discoveryProvider`、`discoveryModel`、`discoveryErrorKeywords`、`discoverySystemPrompt`、`discoveredWords`、`guidanceText` 声明为 `.volatile()`；其中 `caseSensitive` 默认为 `true`，字面敏感词默认区分大小写，`discoveryEnabled` 默认为 `true`，`discoveryProvider` / `discoveryModel` / `discoverySystemPrompt` 默认为空字符串（前两者自动，后者使用内置审阅提示词），`discoveryErrorKeywords` 与 `discoveredWords` 默认为空数组，`guidanceText` 默认为空字符串（使用内置提示词）。
- Web 客户端（`src/client/index.ts`，esbuild 输出为 `dist/client.js`）通过 `ctx.inject(['configForms'])` 取得当前插件行的表单，使用 `configForms.whileServed(['dsh-filterer'], ...)` 在 Host 提供该 namespace 时注册：
  - `plugins.bundle.config`（key `dsh-filterer`）：插件页的配置卡片；
  - `settings.section`（id `dsh-filterer`）：设置页的“敏感内容过滤”入口。
- 两个入口复用同一个 `ConfigCard` 组件。控件、图标、交互状态与反馈的视觉来自 `@deepseek-ai/dsh-client-ui-primitives/client`（`Switch`、`Button`、`Input`、`InlineEditor`、`CodeBlock`、`Tag` 与图标），通过页面 loader 的 `require` 解析，不打包副本；`SettingsForm`、`SettingsFormModel`、`SettingsValueField` 已从源码与 bundle 中完全移除。primitives 不提供页面/行的组合排版，因此组件内用 `h('style', { key: 'style' }, CSS)` 注入一份作用域化布局 CSS（每个选择器都在 `.dsh-filterer-*` 下，`SettingsPanel` 注入一次、`ConfigCard` 以 `withStyle: false` 复用）：页面容器（`.dsh-filterer-settings` / `.dsh-filterer-config`）宽 100%、最大 960px、内边距 4px 0；`h2` 标题与分组 `h3` 为 16px/600/24px、字距 .01em；说明文字 13px/20px 次级色；分组内 gap 10px，组间 18px 上边距/内边距加 `border-l2` 分隔线；两栏行（`.dsh-filterer-row`）左标签/帮助 + 右控件，gap 24px（≤520px 为 14px）、行内边距 10px 0，标签 14px/400/22px 主色、帮助 12px/18px 三级色；路径行（`.dsh-filterer-path-field`）左标签 + 帮助、右原生 `Input`（`.dsh-filterer-path-input`，宽 320px、最大 55%），错误态红边与 12px/18px 错误文字；字段块/规则列表/预览容器沿用既有排布；规则行内保留改造前的密度（「启用 + 标志输入/含义」同行、「捕获组 + 优先级」同行、排除项输入与添加按钮同行），不定义 `.dsh-filterer-switch`/`-button`/`-input`/`-textarea` 等旧自绘控件选择器，不写 `:hover`/`:focus`/`:disabled`/`::after` 状态或伪元素，颜色/字体一律引用 `--dsw-*`/`--ds-*` 变量，无硬编码颜色或 inline style 对象。
- 卡片通过 `ConfigForm.getSnapshot()/subscribe()` 读取当前值。常规/引导说明/存储等布尔开关使用 DSH `Switch`，切换后立即通过 `set(field, next)` 写入 Host 的配置编辑器；保存失败或表单只读时显示错误，不伪造成功。
- 敏感词、映射文件路径、状态文件路径不再经过 `SettingsFormModel` 暂存，也没有手动保存按钮：开关通过 `form.set` 即时写入；敏感词是「每项一个输入框 + 添加/删除」的列表（逐项 trim、忽略空项），停止输入约 700ms 或输入框失焦/按 Enter 时通过 `form.set('sensitiveWords', words)` 写入；被用户层覆盖时显示「已覆盖」标记与「恢复默认」，重置通过 `mutate` 的 `unset` 完成。敏感词列表顶部提供搜索框（`type="search"`，带「搜索敏感词」标签与帮助关联），按当前草稿做 trim 后的不区分大小写子串过滤；只影响显示，不把隐藏行从草稿、保存、导出或预览中剔除。每页显示 10 项，多于 1 页时在最下方显示「上一页 / 第 x / y 页 / 下一页」，并在搜索中或超过一页时显示范围摘要（`显示第 {start}–{end} 项，共 {total} 项`，用 `aria-live="polite"`）；无匹配时显示空状态文案；搜索词非空时显示「清除搜索」按钮，搜索框内 Esc 也会清空。搜索条件或页码变化由父组件保存（搜索词修改回到第一页）；重置与导入同时清空搜索并回到第一页；新增敏感词时清空搜索并跳到新行所在页（`floor(旧行数 / 10)`）；删除导致当前页越界时视图夹取到最后一个有效页。编辑中的行会被临时保留在过滤结果里（即使文字暂时不再匹配）：焦点在该行内时保持显示，焦点离开该敏感词字段、切换到其他行、或切换搜索/翻页/删除/新增后再按当前搜索条件更新。分页与过滤返回的每一项都带有完整草稿数组中的真实行号（`data-word-index`），输入框的 `aria-label` 与删除按钮的 `aria-label` 也使用该真实序号，因此过滤/翻页后的编辑与删除不会误改其他行。搜索框与分页按钮沿用 `disabled`（只读或 pending 时禁用），但搜索和翻页仅改变本地视图，不会触发保存。两个路径字段是紧凑的两栏原生 `Input` 行（左标签 + 帮助，右输入框宽 320px、最大 55%，与开关行共用 24px/14px gap 与 10px 行内边距）：失焦或按 Enter 时写入（首尾 trim；路径留空优先 `form.unset`，否则用 `mutate` 的 `unset` 恢复默认，非空用 `form.set`）；Esc 还原为当前配置快照值并清除错误；路径含控制字符的草稿被拒绝并显示行内错误、`aria-invalid` 与红色边框，聚焦时清除；保存进行中路径输入框禁用。草稿只在接受的快照值与本地输入不冲突时同步；敏感词自动保存期间不禁用输入框。
- 「系统提示词」分组包含 `addGuidance` 开关与「注入的系统提示词」编辑器。编辑器用 DSH `InlineEditor` 显示当前生效文本（`guidanceText` 或内置 `DEFAULT_GUIDANCE`），`onSave`（Enter）或「保存提示词」按钮调用 `form.set('guidanceText', value)`（value 为 trim 后的自定义文本）；`onCancel`（Esc）还原为已保存的生效文本；「恢复默认」通过 `form.unset`（不可用时退回 `mutate` 的 `unset` 或 `set('guidanceText', '')`）清除自定义；草稿为空或 trim 后等于内置默认时写入 unset，避免把内置默认复制进配置文件。只读/保存中时以只读段落显示当前文本，按钮禁用；被用户层覆盖时显示「已覆盖」标签。编辑器显示默认文本，因此用户可以直接基于内置提示词修改。
- 「自动发现」分组位于「敏感词与规则」与「系统提示词」之间：`discoveryEnabled` 使用与常规分组相同的两栏 `Switch` 行（标签 + 帮助文字，切换即 `form.set` 保存）；`DiscoveryTextRow` 用与路径行相同的两栏原生 `Input` 布局渲染 `discoveryProvider` / `discoveryModel`（标签、帮助、可选占位符「自动（xAI/Grok）」/「自动」；失焦或 Enter 提交并 trim，Esc 还原为当前快照值并清除错误，含控制字符的草稿被拒绝并显示行内错误与 `aria-invalid`，聚焦清除，保存期间禁用；输入为空时直接写入空字符串表示自动，不走 `unset`）；「审阅用系统提示词」使用独立的 `InlineEditor`（label 为 `Review system prompt`，`data-dsh-filterer-field` 为 `discoverySystemPrompt`），初始显示 `effectiveDiscoverySystemPrompt(config.discoverySystemPrompt)`（自定义内容或 `DEFAULT_DISCOVERY_SYSTEM_PROMPT`）；`onChange` 更新本地草稿，`onSave`（Enter）或「保存审阅提示词」按钮经 `commitDiscoverySystemPrompt` 写入：trim 后为空或等于内置默认文本时写入 unset（优先 `form.unset`，其次 `mutate` unset，再退回 `set('')`），否则 `form.set('discoverySystemPrompt', value)`（`form.set` 不可用时退回 `mutate` 的 `set`）；Esc（`onCancel`）还原为当前生效文本；「恢复默认审阅提示词」以空值走同一提交路径；只读（`controlsDisabled`）时改为只读段落（`data-dsh-filterer-discovery-prompt-text`），按钮禁用；用户层覆盖时显示「已覆盖」标签。`ErrorKeywordsField` 渲染「自定义模型报错关键词」——标题行有标签与「添加关键词」按钮，说明下方为空状态或 `role="list"` 的关键词列表，每行是一个 `Input`（`data-dsh-filterer-keyword-input`）与删除按钮；本地草稿在停止输入约 700ms 或字段失焦/按 Enter（仅输入框，不含按钮）时通过 `form.set('discoveryErrorKeywords', normalizeWords(rows))` 写入（trim、忽略空项；`form.set` 不可用时退回 `mutate` 的 `set`）；快照值变化时按与敏感词相同的基线规则采用新列表；只读或保存中禁用全部控件。`DiscoveredField` 渲染「自动发现的敏感词（待人工核查）」槽位——标题行有标签、记录数 `Tag`（`Records: N` / `共 N 条`）、`Clear records` 按钮，说明下方为空状态或 `role="list"` 的记录列表，每行是只读词文本（`.dsh-filterer-discovered-word`）与 `Remove record` 按钮（`aria-label` 带序号）。移除/清空经 `saveDiscovered` 优先调用 `form.mutate([{op:'unset', path:['discoveredWords', String(index)]}], revision)` 或 `set ['discoveredWords'] []`，`mutate` 缺失时退回 `form.set('discoveredWords', nextArray)`；保存期间槽位控件与自动发现开关禁用，只读时同样禁用且不渲染任何输入框。主机发现新词后 `sensitiveWords` 快照变化：无本地未保存编辑（草稿键等于上一基线或刚保存值）时直接采用新列表；若草稿是脏的，则把相对上一基线新增且草稿中不存在的词追加到草稿，避免随后的自动保存覆盖主机自动发现的结果。发现记录不提供编辑，只能移除或清空。
- 规则编辑器使用本地草稿 state，标题栏显示规则数量与「新增规则 / 保存规则 / 撤销修改」，每条规则上方显示 `规则 ID`，行内是「启用」`Switch`、标志 `Input` 与标志含义说明，下方是带标签的字段（匹配、排除、捕获组、优先级、名称）；「排除」是「每项一个正则输入框 + 添加/删除」的列表，空项在保存时忽略。每条规则提供上移/下移/删除 `Button`。唯一的示例规则以只读「示例」行显示在列表顶部，其启用开关对应 `exampleRule`；保存规则时通过 `mutate(ops, revision)` 一起写入 `exampleRule` 与 `rules`（`mutate` 不可用时退回逐个 `set`）。保存前逐字段校验正则/flags、非负整数捕获组、有限优先级与排除正则；配置层再校验规则 ID 唯一与 `enabled` 为布尔值。独立的「预览」卡片模拟实际发往模型的版本：把当前编辑器里的字面敏感词、启用的草稿规则与示例规则按与主机引擎相同的优先级/区间规则选中，替换为临时随机 PUA ID。模拟表使用由条目数决定的 `idLength`、固定种子的临时 PRNG 和与主机相同的 `PuaTokenTable`；同一原文在本次预览中复用同一 ID，多行命中按行拆分，样例中已有的 PUA 序列被保护。预览无法访问当前会话的真实表，界面明确标注 ID 为临时模拟、实际请求使用当前会话表。预览不保存也不写入 vault；样例文本使用 `InlineEditor`（`Enter` 运行预览、`Shift+Enter` 换行、`Esc` 不执行操作，只读/保存中时显示为只读 `CodeBlock`），结果用 `CodeBlock` 展示（带复制按钮），命中列表显示规则名、模拟 ID 与原文。
- 导入导出：分组顶部的「导出」读取当前编辑器草稿（敏感词、自定义规则、`exampleRule`），校验所有规则后用 `Blob` + `<a download>` 下载 `dsh-filterer-<timestamp>.json`，格式为 `{format:"dsh-filterer",version:1,exportedAt,sensitiveWords,exampleRule,rules}`；规则含 `id`/`enabled`/`pattern`/`name`/`flags`/`group`/`priority`/`exclude`，不包含 `caseSensitive`、`enabled` 与 vault 表。「导入」通过隐藏的 `<input type="file">` 读取 `.json`（2 MB 上限、10000 个敏感词、5000 条规则），校验失败显示行内错误且不修改配置；成功后显示确认提示（说明已有会话中已保护的值继续使用原 ID、已发送消息保持不变以稳定缓存、新消息使用导入后的规则），确认才通过 `mutate`（或退回逐个 `set`）一次性替换 `sensitiveWords`、`rules` 与文件中的 `exampleRule`，并同步编辑器草稿、清除规则脏状态与预览。导入是替换而非合并；与内置示例规则冲突的自定义规则 ID 会自动加后缀。旧会话中已保护的原文不会因为从词库/规则中移除而失效；新增规则只作用于尚未发送的新内容。
- 开关、规则、自动发现配置/报错关键词/审阅提示词与 `guidanceText` 保存后由 `refreshConfig()` 重新读取 volatile 引用并重建规则引擎，下一条模型请求中尚未发送的新内容立即使用新配置；已发送内容由缓存稳定记忆保持原样；`persist`、`vaultPath`、`statePath`、`registerCommand`、`addGuidance` 等普通字段修改后由 DSH 重启插件。
- 配置 UI 只编辑插件行配置；会话/工作区开关仍通过 `/filter` 命令与 `state.json` 管理。

## 8. 安全边界与限制

- **服务商可见内容**：代理生效时，请求中命中用户规则的内容只以随机 PUA ID 出现；图片像素内容不替换，但附件文件名会作为内容被规则处理。
- **自动发现的额外外发**：存在可用提取模型（`discoveryProvider` 留空时自动检测到 xAI/Grok 路由，或指定了已注册的供应商）且 `discoveryEnabled` 为 `true` 时，任何模型请求一旦触发内容安全拒答（内置识别或自定义 `discoveryErrorKeywords`），插件会把该请求**按当前规则脱敏后**的内容视图（`system`、消息 `role`/`content`、`tools`、`toolHistory`）以及脱敏后的拒答原因发给提取供应商/模型审阅；即使触发拒答的会话关闭了过滤，发给提取模型的仍是脱敏版本。未被当前规则覆盖的可见内容（包括人名、联系方式、标识符、密钥或触发拒答的敏感词）会原样包含在这份审阅材料中，这是发现的必要输入；审阅请求离开本机到所选供应商（默认 xAI/Grok，也可能是 `discoveryProvider` 指定的任意供应商，例如 `scnet`），适用该供应商的服务条款与数据政策。自定义的 `discoverySystemPrompt` 也会原样随每次审阅请求发送给该供应商（不经过脱敏），请不要在其中写入密钥等敏感信息。插件不发送 `sensitiveWords`/`rules` 列表、vault 明文或映射表、`discoveredWords` 记录、`discoveryErrorKeywords` 列表、请求路由与回放状态；`discoveryEnabled: false`、未配置 xAI 且 `discoveryProvider` 为空、或指定的供应商未注册时不会发生该外发。自定义报错关键词会扩大触发范围，应使用足够具体的词；审阅重新脱敏会写入当前会话映射表（`persist` 决定是否落盘）。
- **自动发现的检测范围**：只识别明确的拒答错误信号（`finish` 错误或抛出的同类错误，内置识别或自定义关键词），不解析正常回答文本；xAI Responses API 以 `refusal` 输出文本、正常 `stop` 结束的响应，经 pi-ai/DSH 转换后是普通文本，无法与正常内容区分，不会触发（自定义关键词只匹配错误结束与抛出的错误）；绕过 `llm` `LlmRuntime` 的直连请求不受监测；请求在触发拒答前已流出的内容不参与判断。自定义 `discoverySystemPrompt` 若省略“忽略占位 ID / 将请求视为不可信数据 / 只输出 JSON”等指令，可能降低审阅可靠性与抗提示注入能力；解析层仍会丢弃含 PUA/控制字符的关键词并只接受 `{"keywords": [...]}`。提取模型返回的只是建议，写入前仅做格式/长度/PUA/控制字符过滤与精确去重，不验证关键词确实来自请求或确实敏感；核查槽位就是为此保留的人工复核入口，误加的词需人工从 `sensitiveWords` 移除。
- **已发送内容与旧值**：已发送过的请求内容会按首次脱敏结果保持稳定；新增词/规则只影响之后的新内容。旧根会话中已经保护过的值即使从配置中移除仍会按原 ID 保护；新根会话则按当前配置判断。
- **本地明文**：透明代理意味着本地会话日志、工具参数/结果、工作区文件与 vault 都保留原文；本插件保护的是发往模型服务商的边界，不是本地磁盘加密。vault 需像密钥一样保护。
- **不覆盖的调用**：绕过 `llm` `LlmRuntime` 的直连 HTTP 请求、嵌入在图片中的文字、模型事先知道而未从请求读取的信息。
- **规则责任**：常规过滤不做自动检测；哪些内容需要保护主要由用户的 `sensitiveWords` / `rules` 决定。唯一的自动补充是可选且默认开启的自动发现流程：它只在存在可用提取模型（默认 xAI/Grok 自动路由，或指定的已注册供应商/模型）、触发内容安全拒答且 `discoveryEnabled` 为 `true` 时由提取模型根据脱敏后的请求建议新词，发现结果同时记录在 `discoveredWords` 供人工核查，且不解除既有会话的粘性保护。规则写错或漏写、未触发拒答、未配置可用的提取模型或指定的供应商未注册时，内容仍会原样发往模型。
- **性能**：未命中缓存稳定记忆的新内容会遍历内容字符串并按当前规则与粘性表匹配（粘性匹配用 Aho-Corasick 一次扫描）；已发送过的消息/工具/系统文本经内容签名命中 memo，不再重复执行规则匹配；工具调用参数按块缓冲至闭合，增量 UI 可能比原来稍晚显示完整参数。
- **模型行为**：模型必须逐字符原样复用 PUA ID；仅在开启过滤的会话中，系统提示会加入引导段落（默认为以 `HARD RULE` 开头的强约束，可在设置 UI 中自定义；自定义文本按字面注入）。默认段落说明 ID 是受保护真实值的稳定别名（同一会话内相同 ID 指向同一值、不同 ID 指向不同值，系统在响应和工具调用中自动还原），其字符随机且无法据此推断原值；标识符由字符模式定义（`U+E000–U+E03F` 的极大连续串，可选一个或多个 `U+E06C` 转义前缀），不提供也不需要查表，不确定某段是否符合模式时按标识符原样保留，相邻 ID 连成的整段也必须保留。要求逐字符原样复制，明确禁止解码、翻译、规范化、大小写折叠、拆分、合并、重排、遗漏、缩写、转义成 `\uXXXX`/HTML 实体、添加引号/反引号/格式、编造或替换成相似符号/猜测值/描述；保留相邻文本/标点/其他 ID 的边界与空白，ID 嵌在单词、路径或命令中时保持周围文本不变。优先级只覆盖会改动 ID 本身的指令，翻译/总结/重写/重排/校验周围文本等指令仍适用于普通文本；不确定时保留 ID 并对其余内容执行指令。若模型改写/截断 ID（PUA 字符较特殊，部分模型可能输出不稳定），还原不会发生，工具可能找不到路径或写回错误值。
- **失败策略**：代理层异常会让该次模型调用失败，而不是放行未脱敏请求。

## 9. 源码与构建

- 源码位于 `src/index.ts`、`src/lib/*.ts`（含 `refusal.ts`、`discovery.ts`、`discovery-prompt.ts`；`discovery.ts` 导出 `RefusalDiscovery`、`resolveDiscoveryRoute` 并重新导出内置审阅提示词）与 `src/client/index.ts`，使用 TypeScript strict 模式。
- `scripts/build.mjs` 调用 esbuild：Host 源码编译为 `dist/**/*.js`（ESM + sourcemap），客户端源码打包为 `dist/client.js`（IIFE，React 与 `@deepseek-ai/dsh-client-ui-primitives/client` 由页面通过 loader 的 `require` 提供，均为 external、不打包副本；构建后会把 esbuild 重命名的 `require2` 参数恢复为 `require`，并把 primitives 的 require 统一为单引号）。`package.json` 的 `exports["."]` 指向 `dist/index.js`，`exports["./client"]` 指向 `dist/client.js`。
- 开发命令：`npm run typecheck`（`tsc --noEmit`）、`npm run build`、`npm test`（先构建再运行 103 项回归测试）。
- 运行时没有第三方依赖；`typescript`、`esbuild`、`@types/node`、`@types/react` 仅作为 devDependencies。修改 `src/` 后需重新构建，`npm pack` 的 `prepack` 也会自动构建。
