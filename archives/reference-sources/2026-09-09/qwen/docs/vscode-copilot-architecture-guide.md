# VS Code Copilot BYOK 扩展架构补强指南

> 以 **Qwen for GitHub Copilot Provider**(`customLlm.*` → `vscode.lm.registerLanguageModelChatProvider`)为样本。
> 适用于所有向 Copilot Chat 注册自定义语言模型的 Language Model Provider 扩展
> (GLM-for-Copilot、Kimi、OpenRouter 桥接等同理)。
>
> **本指南分两篇：**
>
> - **第一篇 · 边界与取证** —— 聊天通道的契约、模型目录/发现/密钥的工程基线、"模型不显示"的分层排障法。
> - **第二篇 · 异模态支持蓝图** —— 如何让扩展支持图片/视频/语音识别/语音合成模型的**输入与输出**：
>   通道能力矩阵、三平面设计、端点适配、任务生命周期、分阶段实施。
>
> 两篇的关系是：**第一篇划出"不能做什么"的硬边界，第二篇给出"那要怎么做成"的绕行架构。**
> 不理解边界就直接动手，会写出 §19 里那些必然失败的垃圾代码。

---

## 0. 全景:一次"选模型 → 发消息"到底经3.8 Flash 模型没有出现在这里

第二个问题：我们刚刚明明要摘除一些模型的知识，为什么只添加了很多内容？我没看到什么减少的行。过几层

```
settings.json (customLlm.providers / customLlm.models)
      │  扩展激活、设置监听、模型发现(discovery)写入
      ▼
provideLanguageModelChatInformation()      ← VS Code 每次刷新模型列表时调用
      │  返回 LanguageModelChatInformation[]
      ▼
VS Code 核心:model picker 状态机
      │  ⚠️ 叠加自己的持久化可见性:state.vscdb → chatModelVisibility.hiddenModels
      ▼
Copilot Chat 前端(Manage Models / 下拉列表)
      │  用户选择 + Configure model(configurationSchema)
      ▼
provideLanguageModelChatResponse()         ← options.modelConfiguration 携带用户选项
      │  组装 OpenAI 风格 body → POST {baseUrl}/chat/completions
      ▼
网关(DashScope Coding Plan / Token Plan / LiteLLM / OpenRouter …)
      │  ⚠️ 按 model id 路由:聊天模型 → OpenAI 兼容层;生成模型 → 原生任务后端
      ▼
SSE 流 → progress.report(TextPart / ThinkingPart / ToolCallPart / DataPart)
```

**架构补强的第一原则:每一层都可能有独立状态,任何一层都能让模型"消失"或"报错"。**
排障时必须逐层取证,而不是只改自己扩展的代码(见 §6)。

---

## 1. 注册面:contributes 与 provider 契约

### 1.1 必须做对的事

| 项 | 要点 |
| --- | --- |
| `contributes.languageModelChatProviders` | `vendor` 是全局命名空间。**用独立 vendor**(如 `qwen-copilot`),不要蹭 `custom-llm` 这类通用名——同 vendor 会被后注册的扩展整体覆盖,且两份扩展互相踩设置。激活时做一次冲突扫描:`vscode.extensions.all` 里找相同 vendor 的其他扩展并告警。 |
| `activationEvents` | 需要 `onLanguageModelChat:vendor` 让 Copilot 冷启动时正确拉起扩展。 |
| 返回的 `id` | picker id 是**跨层主键**:它进入 `chatModelVisibility`、`chatModelRecentlyUsed`、`chat.chatMode.session.*` 等所有持久化状态。一旦发布就不要改 id 语义(改 id = 用户旧状态全部错位)。 |
| 多 provider 同 id | 两个供应商都叫 `glm-5.2` 时必须命名空间化为 `providerId/modelId`,响应侧再 `splitPickerId()` 还原。 |

### 1.2 `LanguageModelChatInformation` 的隐藏字段

```ts
{
  id, name, family, version, detail,
  maxInputTokens, maxOutputTokens,     // 决定 Copilot 的上下文进度条与自动截断
  showInModelPicker: true,
  capabilities: {
    toolCalling: true,
    imageInput,          // @types/vscode 官方字段
    vision,              // workbench 内部读这个
    supportsImageToText, // Copilot 扩展自己的 class 读这个
  },
  configurationSchema,   // 非公开:渲染 "Configure model" 下拉(如 reasoning effort)
}
```

**三个视觉字段名必须同时设置**——不同消费方读不同字段,只设一个会出现"这里显示支持、那里不支持"的分裂。
`configurationSchema` 的选择通过 `options.modelConfiguration.reasoningEffort`(旧版是 `options.configuration.*`)回流,要双路读取并容错。

---

## 2. 模型目录:三张表 + 自愈

### 2.1 三张表各司其职

| 表 | 作用 | 消费方 |
| --- | --- | --- |
| `DEFAULT_MODELS` | 内置目录(冷启动与升级补种) | `customLlm.models` |
| `KNOWN_LIMITS` | 按 id 前缀的官方 token 规格 | 发现合并、`customLlm.model` 设置项 |
| picker 层过滤 | `hidden !== true` 才上报 | VS Code |

### 2.2 一次性 bootstrap 是反模式 → 自愈式补种

v0.7.1 之前的 bug:默认目录只在"无 provider 且 models 为空"时写入一次。后果:

- 老用户升级后,**新加入目录的模型永远不出现**(列表已非空,直接 return);
- 配置过 provider 的用户,目录完全依赖端点发现——发现失败 = picker 空白。

正确姿势(`seedMissingDefaultModels()`):

```
每次启动 + 每次 discovery:
  目录中每个 id,若目标 provider 名下不存在 → 追加
  已存在的条目 → 零触碰(用户编辑永远优先)
```

两个约束:

1. **只给"目录的老家"补种**。Qwen 目录属于 DashScope(正则匹配 `dashscope*.aliyuncs.com` 主机);
   给 OpenRouter/Ollama 网关注入 `qwen3.8-max` 只会制造请求即 404 的坏条目。
2. **写入后必须 `notifyModelsChanged()`**(或依赖 models 变更 watcher),否则 picker 不刷新。

### 2.3 token 上限的三方裁决

端点报告、内置官方规格、用户手调三者会打架。实战结论(DashScope Coding Plan 网关):

| 字段 | 谁赢 | 原因 |
| --- | --- | --- |
| `maxInputTokens`(UI 显示的上下文窗口) | **官方规格** | 网关把 1M 模型报成 144K,直接污染显示 |
| `maxOutputTokens`(实际发送的 `max_tokens`) | **端点报告** | 网关**强制**自己的 16K 上限,发 131072 会被掐连接 |
| 用户手调值 | 永远赢 | 判定法:prev ≠ 端点值 **且** prev ≠ 官方值 才算手调 |

前缀匹配注意:具体前缀必须排在宽泛前缀之前(`qwen3-coder-plus` 先于 `qwen3-coder`);
代理命名空间 id 要先取最后一段再匹配。

---

## 3. 发现(discovery):网关元数据不可信

### 3.1 双端点策略

先 `/model/info`(LiteLLM 风格,带 `mode`/`blocked`/`supports_vision` 等富元数据),
任何失败(404/超时/空数组)**必须**回落到标准 `/models`——回落逻辑不能被前一请求的异常吞掉。

### 3.2 元数据的坑

| 字段 | 现实 | 对策 |
| --- | --- | --- |
| `context_length` | 网关普遍报错 | 见 §2.3 |
| `supports_vision` | Coding Plan 对**所有**模型报 false | 官方目录说支持 → 强制 true |
| `mode` | `/models` 端点根本不返回 | 需要 id 兜底分类(§4) |
| 非聊天模型 | 混在 `/models` 里 | 见 §4 |

`hidden` 的裁决:**存量条目以用户为准**(取消隐藏不该被下次刷新撤销),
元数据只对新出现的第一次生效。

---

## 4. 通道边界:聊天 provider 能承载什么(本指南最重要一节)

### 4.1 硬边界

`LanguageModelChatProvider` 是**纯文本(含图片输入/工具调用)通道**:

- ✅ 文本输出、`ThinkingPart`、`ToolCallPart`、图片**输入**(vision)
- ❌ 把生成的图片/视频/音频**交付**给 Copilot Chat——协议里根本没有这个返回类型

因此,以下模型族**无论怎么写代码都不可能工作**:

| 能力 | 例子 | 真实调用方式 |
| --- | --- | --- |
| 图片生成 | `wan2.7-image-pro`, `qwen-image-3.0-pro`, `z-image-turbo` | 原生 `/api/v1/services/aigc/...`(异步任务) |
| 视频生成 | `happyhorse-1.1-i2v/t2v/r2v` | 视频合成任务 API |
| 语音识别 | `qwen-audio-3.0-asr-flash` | 录音文件识别 API(官方明示不支持 OpenAI 兼容协议) |
| 语音合成 | `qwen-audio-3.0-tts-plus` | 流式合成 API |
| 实时对话 | `qwen-audio-3.0-realtime-plus` | WebSocket 实时通道 |

### 4.2 报错指纹速查

看到这种 400 就说明**请求被路由到了非聊天后端**:

```
Input should be 'user': input.messages.0.role
Input should be a valid list: input.messages.0.content
```

- OpenAI 兼容层的错误是 `{"error":{"message","type","code"}}`;
- `input.messages.N.*` 这种 pydantic 路径式校验 = DashScope **原生生成接口**的 schema
  (`messages[0].role` 必须 `user`、`content` 必须是 `[{"text":...}]` list)。
- 聊天请求带 system 前导 + string content,必然全中。

### 4.3 正确处置:分类摘除,而不是适配

1. 独立模块(`src/models.ts`,**不 import vscode**,保证可单测)维护 `NON_CHAT_MODEL_PATTERNS`:
   锚定前缀(`^wan\d`、`^qwen-audio`、`^happyhorse`、`^cosyvoice`…)+ 任务后缀
   (`-t2i|-i2v|-t2v|-r2v|-v2v|-asr|-tts`)+ 命名空间取最后一段。
2. 发现阶段直接 skip(不入库),而不是 hidden=true——反正永远不能用,留着只是噪音。
3. **存量清理**:每次启动 `pruneNonChatModels()` 无条件跑一遍(先于 discovery,
   因为 discovery 可关可败)。**发现逻辑只会加,不会减——没有 prune,老版本导入的坏条目永生。**
4. 反向白名单要精确:`qwen-vl*`(图片输入)、`qwen3-omni*`(兼容协议聊天)**必须保留**。
5. 规则两侧都要测试:该拦的全拦 + 该放的零误伤(见 §7)。

---

## 5. 密钥与设置同步

- **API key 只住 SecretStorage**。settings.json 里出现明文 → 启动迁移(先写 secrets 再清设置,
  写失败不丢 key);按 scope(Global/Workspace/Folder)逐一迁移,读取优先级高的 scope 先处理。
- **哨兵模式**:设置项回填 `********` 占位,Settings UI 密码框显示实心圆点(“已存密钥”),
  真 key 永不落盘。相等值写入不会重触发 watcher,天然防循环。
- 双向同步要防回声:scalar 设置 → providers(下行)、providers → scalar 设置(上行投影),
  两边都遵守"值相等不写"。

---

## 6. 排障手册:"模型不显示"的分层定位

> 教训实例:`qwen3.8-max` 明明在 `customLlm.models` 里且配置正确,picker 就是不显示。
> 两轮修改扩展代码(目录、补种)全部无效——因为**问题根本不在扩展层**。

### 逐层取证顺序

```
1️⃣ 扩展写了没有?
   settings.json → customLlm.models 有没有该 id?providerId 对不对?
   Output 面板 "Qwen Copilot":看 [defaults] / [discover] / [cleanup] 日志

2️⃣ 扩展报给 VS Code 了没有?
   provider.ts 日志:provideLanguageModelChatInformation(...): returning N models
   N 里含它吗?含 → 问题在扩展之外。

3️⃣ VS Code 把它藏了没有?(最隐蔽的一层)
   sqlite3 "%APPDATA%\Code\User\globalStorage\state.vscdb" \
     "SELECT value FROM ItemTable WHERE key='chatModelVisibility';"
   → {"hiddenModels":["qwen-copilot/qwen3.8-max", ...]}
   key 格式 = `vendor/modelId`。用户在 Manage Models 里点过一次 Hide 就永久生效,
   与扩展的 hidden 标志无关,扩展代码改破天也没用。
   修复:Manage Models → Show hidden → 重新勾选(不要手改 DB,VS Code 退出时会回写覆盖)。

4️⃣ 还有别的实例抢注吗?
   %USERPROFILE%\.vscode\extensions\extensions.json 里同 vendor 的旧版本;
   其他扩展注册了相同 vendor。
```

### 判定"是数据问题还是状态问题"的黄金手法

**找对照组**:同 provider、同结构的两个模型,一个显示一个不显示(本例 max vs flash)→
逐字节 diff 设置里的两个条目 → 完全相同 ⇒ 差异必然在设置之外的层。
不要对着"看起来最像原因"的代码反复输出。

---

## 7. 工程质量基线

- **纯函数下沉**:分类/解析/估算逻辑(sse、tokens、models)放无 vscode 依赖的模块,
  编译后用 `node --test` 直测 `out/*.js`。provider 主文件里的逻辑 = 不可测逻辑。
- **回归测试两侧都写**:拦截集(每个真实坏 id)+ 放行集(每个易误伤的聊天 id,
  如 `qwen3-omni-flash`、`deepseek-v4-pro`)。
- **日志即证据链**:每个决策点写 Output——"端点报了 144K,采用官方 991808"、
  "skipped N non-chat models"、"removed stale entry"。没有日志,排障就是考古。
- **幂等写设置**:任何"每次启动都跑"的写路径,必须先比较再写、无变化不落盘
  (等值写入不触发 watcher,避免启动风暴)。
- **文档同步**:CHANGELOG 记录**根因**而非症状("为什么 400"比"修了 400"值钱十倍)。

---

## 8. 反模式清单(血泪浓缩)

| 反模式 | 后果 | 正解 |
| --- | --- | --- |
| 默认目录一次性 bootstrap | 升级用户永远看不到新模型 | 自愈式补种(§2.2) |
| 信任网关报的 context_length | 1M 模型显示 144K | 输入窗口信官方,输出上限信端点(§2.3) |
| 靠 `mode` 元数据过滤非聊天模型 | `/models` 端点没有 mode,坏条目漏进 picker | mode 优先 + id 规则兜底(§4.3) |
| 只做发现不做清理 | 坏条目一旦入库永生 | 启动无条件 prune(§4.3) |
| 给任意网关补种内置目录 | OpenRouter 上出现发不出去的条目 | 只给目录的"老家"补种(§2.2) |
| 模型不显示就改扩展代码 | 两轮修改无效,真因在 `chatModelVisibility` | 分层取证(§6) |
| 明文 key 存 settings.json | 泄漏面扩大到同步/工作区 | SecretStorage + 哨兵(§5) |
| 分类逻辑写在 provider.ts 里 | 无法单测,规则腐化 | 无 vscode 依赖的纯模块(§7) |

---

*基于 qwen-for-github-copilot-provider v0.7.2 实战总结(2026-08)。*
