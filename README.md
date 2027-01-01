# dsh-native-disclosure

为 DeepSeek Harness（DSH）提供**原生函数调用 + 渐进工具披露**的工具根插件：模型仍然直接调用工具（不经过 `run_code`/PTC），但每个模型步骤只声明常驻工具（core + 已预热 + 3 个桥工具），其余已注册工具进入延迟目录，通过 `tool_search` / `tool_describe` / `tool_call` 按需发现和调用。

它是 [dsh-tool-search](https://github.com/Letter2025/dsh-tool-search) 的替代方案：dsh-tool-search 在原生模式下依赖 `tools.restrict()` 隐藏工具，而 DSH 0.4.0-rc.2 的 `restrict()` 只过滤继承来的工具，**遮不住在 Agent 作用域上注册的工具**（如 mnemon、timeline、strata、各类全局工具插件）。本插件改为实现一个自定义原生根，在根的 `getAll(agent)` 里统一裁剪，因此这些工具也会被延迟。

## 工作原理

- 插件在 profile 作用域调用 `ctx.tools.setRoot(...)`，替换内建的 `tool-registry-native`。
- 根维护所有注册项的完整列表；`getAll(agent)` 只返回常驻集：
  - `core` 列表中的工具；
  - 当前会话已预热的工具（warm 槽，LRU）；
  - `tool_search`、`tool_describe`、`tool_call`；
  - 以及 `FORCED_EAGER` 中的 `skill`。
- 延迟工具仍然注册在案：
  - `tool_search(query, limit?)` 在延迟目录中检索，命中填入空闲 warm 槽（不驱逐已有 warm 工具）；配置了 rerank matcher 时走语义检索，否则退化为关键词匹配。
  - `tool_describe(name)` 返回完整 schema 并把该工具加入 warm 集。
  - `tool_call(name, arguments)` 以真实工具名执行延迟工具。它经 `ToolExecutionPipeline` 作为嵌套子调用运行（与 PTC 子调用相同的 `tool/ptc-dispatch-start`、`tool/ptc-dispatch` 事件），保留审批、守卫、auto-review 与会话事件语义；失败以真实错误返回。
- 系统提示装配阶段追加一个 runtime context `native-disclosure:catalog`（分组列出延迟工具名与简介），并撤下仅属于延迟工具的 `guidance` 提示段；系统提示词正文本身不改动。
- 对自选工具根的预设（如 `ptc` 的 PTC 根、`chat` 的白名单原生根）不生效：它们使用自己最近的根。

## 安装与回滚

> **注意（重要）**：本 bundle 的补丁会禁用内建的 `tool-registry-native`。如果本插件在宿主中加载失败，该 profile 的所有会话都会报 `The selected tool registry is unavailable`。安装前请确认插件能被宿主正常导入。

1. 获取源码（任选其一）：
   - 克隆到本地：`git clone https://github.com/ZhanJN/dsh-native-disclosure ~/.dsh/plugins/dsh-native-disclosure`
   - 或 `git clone` 到任意目录。
2. 在 DSH 中安装 bundle：使用 `plugin_manager` 的 `install_bundle`，`target` 为上面的目录绝对路径。
3. 确保同一 profile 中 **`dsh-tool-search` 已停用或卸载**（两者注册同名桥工具，不能并存）。
4. 新开一个会话使用；已有会话的 Agent 保留旧工具表，需新会话生效。

回滚：

- 在 Plugin Manager 中禁用/移除 `dsh-native-disclosure` bundle；移除后其补丁连同 `tool-registry-native` 的禁用一起消失，内建原生根自动恢复。
- 若需手动恢复：在 profile 的 `cordis.patch.yml` 中加 `- id: tool-registry-native` + `disabled: false`，并停用 `native-disclosure` 插件行。
- 如果只启用了本插件，移除前不必担心工具根丢失；但不要只禁用插件而保留 `tool-registry-native` 的禁用。

### 开发/手装提示

- 本插件以 `link:`（本地路径）方式安装时，插件真实目录不在 profile 的 `node_modules` 下，裸 `import '@deepseek-ai/dsh-tools/pipeline'` 可能解析失败。`lib/index.js` 的 `loadPipeline()` 会依次尝试 `@deepseek-ai/dsh-tools/pipeline` 和从宿主运行时目录（`process.argv[2]`，即 `.../resources/app.asar/dsh`）拼接的 `node_modules/@deepseek-ai/dsh-tools/lib/pipeline.js` 路径，宿主启动参数形式为 `electron(ELECTRON_RUN_AS_NODE) <entry> <runtimeDir> ...`。
- 仅修改本插件目录下文件不会触发热重组；需要通过 profile 侧改动或 `plugin_manager set_bundle` 触发重组（见 DSH 的 preset/插件文档）。

## 配置

### 静态配置（`cordis.patch.yml` 中本插件行）

| 键 | 默认 | 含义 |
| --- | --- | --- |
| `enabled` | `auto` | `auto`：工具数超过 `minCatalogSize` 才启用披露；`on`：强制；`off`：关闭 |
| `minCatalogSize` | `12` | `auto` 模式下启用披露的最小目录大小 |
| `core` | `['todo_write']` | 永远常驻的工具名 |
| `maxWarmTools` | `8` | 每个会话的 warm 槽上限（LRU） |
| `searchDefaultLimit` | `5` | `tool_search` 默认返回条数 |
| `maxSearchLimit` | `20` | `tool_search` 可请求的最大条数 |
| `thresholdPct` | `5` | 清单预算占上下文窗口的比例 |
| `contextWindow` | `128000` | 估算预算用的上下文窗口 |
| `listingMaxTokens` | `4000` | 清单 token 预算上限（tier 1 全量 → tier 2 仅名字 → tier 3 仅分组统计） |
| `configScope` | `auto` | 运行时配置文件的解析范围：`auto`/`user`/`project` |
| `matcherTimeoutMs` | `15000` | rerank 请求超时 |

### 运行时配置

优先读取 `~/.dsh/dsh-native-disclosure.json`（`$DSH_HOME` 存在时用该目录），其次兼容 `~/.dsh/dsh-tool-search.json`；`configScope` 为 `auto` 时，若当前工作区存在 `<cwd>/.dsh/` 下的同名文件则优先用它。文件按 mtime/size 缓存，格式错误只告警并当作不存在。

```json
{
  "core": ["read", "write", "edit", "apply_patch", "glob", "grep"],
  "groups": [
    { "name": "memory", "prefixes": ["mnemon_"] },
    { "name": "agents", "tools": ["subagent", "send_message"] }
  ],
  "preload": { "enabled": true, "topK": 3 },
  "matcher": {
    "endpoint": "https://example.invalid/v1/rerank",
    "apiKey": "…",
    "model": "rerank-model"
  }
}
```

- `core` 与静态配置合并（追加）。
- `groups` 用于清单分组与检索排序（`name` + `tools` 或 `prefixes`）。
- `matcher` 是 OpenAI 兼容的 `/rerank` 接口（`{ model, query, documents }` → `{ results: [{ index, relevance_score }] }`）；未配置时 `tool_search` 使用关键词匹配。
- `preload.enabled` 需要 `matcher`，会在会话首次装配时按最后一条用户消息预热 `topK` 个工具。

## 已知限制

- 探针/评测类工具请注意：常驻工具 + 默认 `maxWarmTools` 会占工具定义 token；`core` 列表不要放太多大 schema 工具。默认 `core` 仅 `todo_write`（与 dsh-tool-search 一致）；本仓库不在生产 profile 中预设任何个人化 `core`。
- warm 变更只对**下一个模型步骤**生效（当前步骤内仍只能经 `tool_call` 调延迟工具）。
- 若某工具的 `guidance` 与其他工具共享同一 section（`guidance.section` 相同），该 section 不会因单个工具延迟而撤下。
- 仅对使用**最近原生根**的 Agent 有效；自选工具根的预设（PTC、自带白名单根的 chat 等）不受影响。
- 依赖 DSH 0.4.0-rc.2 的 `ToolExecutionPipeline`、`system-prompt/assemble` waterfall、`ctx.tools.setRoot` 与 `getAll(scope)` 语义；DSH 大版本升级后需要回归验证。
- 不提供 PTC 程序调用；本插件只服务原生工具调用模型。

## 开发与测试

```bash
node test/smoke.mjs       # 纯模块/引擎离线冒烟
```

真实宿主加载验证（Electron 以 Node 运行）：

```bash
ELECTRON_RUN_AS_NODE=1 "<DSH install>/DeepSeek Harness.exe" --input-type=module -e \
  "await import('file:///<path>/lib/index.js').then(m => console.log(Object.keys(m)))"
```

## 致谢与许可

本项目以 MIT 许可发布；部分模块改编自 [dsh-tool-search](https://github.com/Letter2025/dsh-tool-search)（MIT，© 2026 Letter2025），详见 `THIRD_PARTY_NOTICES.md`。
