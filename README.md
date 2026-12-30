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

插件**不内置任何真实敏感值检测规则**（没有私钥、JWT、API key、邮箱、手机号、身份证等内置检测）。需要过滤什么，完全由配置决定：

- `sensitiveWords`：字面敏感词（默认区分大小写；关闭 `caseSensitive` 后才不区分大小写，并按原文大小写分别映射）。
- `rules`：自定义正则规则，支持 `id`、`enabled`、`name`、`pattern`、`flags`、`group`、`priority`、`exclude`。`enabled: false` 的规则保留在配置中但不会参与匹配。

如果希望过滤路径、文件名、文件夹名、邮箱、密钥等，请自行编写 `sensitiveWords` 或 `rules`；插件对它们一视同仁，统一应用到所有内容字段。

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

配置 UI 使用 DSH 的原生 `Config` schema 与客户端 `configForms` 服务（与 `dsh-change`、`dsh-fingerprint-lab` 等插件同一套方案）。控件、图标、交互状态与反馈的视觉全部来自 `@deepseek-ai/dsh-client-ui-primitives/client`（通过页面 loader 的 `require` 解析，不打包副本）。插件只保留一份随组件注入、以 `dsh-filterer-*` 作用域化的布局 CSS（约 58 条仅含布局/排版/DSH 变量的规则）：页面容器宽 100%、最大 960px、内边距 4px 0；标题 16px/600/24px，说明 13px/20px 次级文字；分组间距 10px、组间 18px 分隔线；两栏开关行左标签 14px/22px + 12px/18px 帮助文字、右控件，gap 24px（≤520px 为 14px）；另有紧凑的路径输入行、字段块、敏感词搜索/分页与规则/预览列表排布。不覆盖 primitive 的外观与状态，也不含硬编码颜色。两个入口复用同一套组件与样式。

- **插件页配置卡片**：插件 → dsh-filterer → 配置，由 `plugins.bundle.config` 插槽渲染。
- **设置页入口**：设置 → 敏感内容过滤，由 `settings.section` 插槽渲染。
- **常规**：全局默认开关、字面词是否区分大小写。两个开关都是 DSH 的 `Switch`，切换后立即通过 `configForms.set` 保存并生效。
- **敏感词与规则**：敏感词是「每项一个单行输入框 + 添加/删除按钮」的列表（每项一个词，空白项忽略）；修改会自动保存：停止输入约 700ms 或输入框失焦/按 Enter 时写入 `sensitiveWords`。列表顶部提供搜索框，按当前草稿做不区分大小写的子串过滤（首尾空白忽略；搜索只影响显示，不改变保存内容）；每页显示 10 项，带结果范围摘要（如「显示第 1–10 项，共 25 项」）与「上一页 / 第 x / y 页 / 下一页」，无匹配时显示空状态。搜索词非空时提供「清除搜索」按钮，搜索框中按 Esc 也会清空；新增敏感词会清空搜索并跳到新行所在页；重置或导入会清空搜索并回到第一页；正在编辑的行即使暂时不匹配搜索也保持可见，失焦后再按当前过滤条件隐藏。搜索/分页下的编辑与删除始终作用于完整列表中的真实行号，导出、预览与规则仍使用全部草稿。规则编辑器使用 DSH 的 `Input`、`Switch`、`Button`、`Tag` 等 primitive：每条规则上方显示 `规则 ID`，行内提供「启用」开关、标志输入与标志含义说明（如「全部匹配 · 忽略大小写」），下方是带标签的字段（匹配、排除、捕获组、优先级、名称）；「排除」改为「每项一个正则输入框 + 添加/删除按钮」的列表，空项在保存时忽略。每条规则提供上移/下移/删除按钮；标题栏显示规则数量，以及「新增规则 / 保存规则 / 撤销修改」。唯一的示例规则 `example-placeholder` 作为只读的「示例」行始终显示在列表顶部，其启用开关直接对应 `exampleRule`。另有一个独立的「预览」卡片：样例文本使用 DSH 的 `InlineEditor`（`Enter` 运行预览、`Shift+Enter` 换行、`Esc` 不执行操作；只读或保存中时显示为只读 `CodeBlock`），结果用 `CodeBlock` 显示（带复制按钮）：字面敏感词与命中的规则都替换为随机的纯 PUA 字符 ID（多行命中按行拆分，样例中已有的 PUA 序列不再被二次替换），命中列表同时给出规则名、模拟 ID 与原文。预览使用临时模拟的随机 ID 并明确标注；实际请求使用当前会话自己的表。预览不保存、不写入映射表。
- **导入导出**：「敏感词与规则」分组顶部提供「导出 / 导入」按钮。导出会以 JSON 文件下载当前编辑器中的敏感词、规则（含启用状态、名称、flags、捕获组、优先级、排除项）和 `exampleRule`；导出前会校验所有规则，存在无效规则时会报错并阻止下载。导入读取同一格式的 `.json` 文件（限制 2 MB / 10000 个敏感词 / 5000 条规则），校验后先显示确认提示（说明已有会话中已保护的值继续使用原 ID、已发送消息为缓存稳定保持不变、新消息使用导入后的规则），确认后通过 `mutate` 一次性写入 `sensitiveWords`、`rules` 和（若文件包含）`exampleRule`；取消则不修改配置。导入是替换而不是合并；`caseSensitive`、`enabled`、vault 映射表不在导入导出范围内。旧会话中已保护的原文不会因为从词库/规则中移除而失效；新增规则只作用于尚未发送的新内容。
- **系统提示词**：独立分组，包含「向系统提示添加 ID 使用说明」开关（`addGuidance`，修改后重启插件）和「注入的系统提示词」编辑器（`guidanceText`）。编辑器使用 DSH 的 `InlineEditor` 多行文本框，初始显示当前生效文本（自定义内容，或内置默认提示词）；`Enter` 保存、`Shift+Enter` 换行、`Esc` 还原为已保存值；「保存提示词」按钮写入自定义文本，「恢复默认」清空自定义并恢复内置默认。留空或内容与内置默认相同都会 unset `guidanceText`，之后内置默认更新会自动跟随；自定义文本会原样注入（不进行变量插值），仅对开启过滤的会话生效。任何改动都在下一条模型请求生效，无需重启。
- **存储与集成**：持久化映射与开关、`/filter` 命令、映射文件路径、会话/工作区状态文件路径。映射文件路径与状态文件路径是紧凑的两栏原生 `Input` 行（输入框宽 320px、最大占行宽 55%），失焦或按 Enter 自动保存（首尾空白会 trim；留空即恢复默认并 unset 用户层），Esc 还原为当前已保存值并清除校验错误；包含控制字符的草稿不会写入，而是在输入框下方显示行内错误与红色边框，聚焦时清除错误；保存进行中路径输入框暂时禁用。开关与规则编辑器继续使用 DSH 的 `Switch`、`Button`、`Input` 等 primitive。

`enabled`、`exampleRule`、`caseSensitive`、`sensitiveWords`、`rules`、`guidanceText` 是 `.volatile()` 字段，修改后会立即生效（下一条模型请求中尚未发送的新内容使用新规则/新提示词，无需重启；已发送内容由缓存稳定记忆保持原样，旧会话中已保护值继续按原 ID 保护）。`persist`、`vaultPath`、`statePath`、`registerCommand`、`addGuidance` 修改后会由 DSH 自动重启插件。配置通过 profile 的配置编辑器持久化，不写入插件自己的状态文件；`/filter` 的会话/工作区覆盖仍保存在 `state.json` 中。开关、敏感词、提示词、路径与规则各自独立保存：开关即时写入；敏感词在停止输入约 700ms 或失焦时写入；提示词通过「保存提示词」/`Enter` 写入；路径在失焦或按 Enter 时写入（路径会重启插件）；规则由「保存规则」写入，保存前逐字段校验。界面底部没有手动保存按钮。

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
npm test             # 先构建，再运行 72 项回归测试
```

`npm pack` 前会通过 `prepack` 自动执行构建；工作区中已保留一份构建好的 `dist/`，直接以 link 方式安装到 profile 即可加载。修改 `src/` 后请重新执行 `npm run build`（或 `npm test`）。

72 项测试覆盖：字面词/大小写、短词 `ass` 嵌入长词 `assistant`/`class` 时的子串替换与整词正则对照、默认无内置检测规则、唯一示例规则、自定义正则与优先级、禁用规则不参与匹配、多行值、已有 PUA ID 不被二次包装、相邻 ID/文本的边界还原、根会话表解析（父子链/缺失父会话/环）、主代理-fork-子代理共享同一张表、跨表还原、持久化与损坏 vault、随机 PUA ID 与长度选择、表满后的 PUA 转义代数、旧格式与非 PUA ID 被拒绝、路径不做专用替换（仅规则命中才替换）、请求内容字段统一脱敏、结构字段保持不变、请求深拷贝脱敏、工具调用 JSON 转义、跨分片响应还原（含逐字符拆分与溢出代数）、会话/工作区开关优先级与持久化、默认关闭后按工作区 opt-in、真实 Cordis 服务上下文下的传输代理端到端往返、volatile 配置热更新（含自定义提示词）、会话粘性保护（规则移除后仍按原 ID 保护、正则捕获与多行值、当前规则部分重叠不拆开旧值、更宽规则可完整覆盖、跨会话隔离）、已发送消息/系统文本/工具稳定与内容变化重新脱敏、缓存记忆签名与 LRU、Config 导出、规则 ID/启用开关与编辑器行数据、引导词仅在开启过滤的会话注入、默认提示词将 ID 定义为真实值别名并按字符模式识别、覆盖条件仅限会改动 ID 本身的指令、自定义提示词原样注入与空值回退内置默认、敏感词与规则 JSON 导出（去重、校验）、导入（确认替换、规则 ID 冲突处理、非法文件拒绝），以及客户端配置卡片/设置页注册、统一设置页排版与布局 CSS 白名单/作用域/配色契约、敏感词/路径自动保存（失焦、Enter、Esc 还原、留空 unset、控制字符行内校验/聚焦清除错误/保存中禁用、重置）、敏感词搜索（大小写不敏感子串、trim、清除按钮与 Esc、无匹配空状态、编辑中的行保留显示、隐藏草稿仍参与保存/导出）、敏感词分页（每页 10 项、上一页/下一页与页码、行索引映射、删除后页越界回退、新增清空搜索并跳到新行所在页、重置/导入后回到第一页）、系统提示词编辑/保存/Esc 还原/恢复默认/只读展示、开关保存反馈、只读/加载/不可用状态、规则增删改查/排序/两步撤销、预览（含随机 PUA 模拟 ID、多行拆分、示例规则命中与清除）与校验。
