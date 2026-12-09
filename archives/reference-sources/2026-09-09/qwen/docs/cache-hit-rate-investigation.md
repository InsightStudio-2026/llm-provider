# 缓存命中率调查报告：Qwen 适配器 vs 百炼服务端

> 调查对象：通过本扩展调用阿里云百炼（Token Plan / Coding Plan 网关，qwen3.8-max 等）时
> prompt cache 命中率仅 89%–94%，低于 GLM Token Plan（~97%）与 DeepSeek 官方（99%–100%）。
> 调查日期：2026-08-30。方法：客户端代码逐行审查 + 三家服务端缓存机制官方文档比对。

---

## 一、结论（TL;DR）

**适配器没有 bug。89%–94% 是"结构性上限 + 百炼服务端概率性缓存"共同决定的正常水平，
差距主要来自厂商机制，不是客户端损耗。**

但有一个此前未使用的优化杠杆：**百炼显式缓存（`cache_control`）**，qwen3.8-max /
qwen3.8-flash 均支持，可把概率性命中变成确定性命中（5 分钟 TTL、命中重置）。
是否值得引入见 §5 权衡。

---

## 二、客户端审查（第一项任务）

### 2.1 测量链路 —— ✅ 正确

命中率计算（`provider.ts` 状态栏 tooltip）：

```ts
const hitRate = snap.cacheHitTokens / snap.promptTokens * 100;
```

- `cacheHitTokens` 直接取自服务端 `usage.prompt_tokens_details.cached_tokens`
  （`provider.ts` usage chunk 解析处），**口径与百炼计费口径一致**
  （官方文档：cached_tokens 是 prompt_tokens 的一部分）；
- `stream_options.include_usage: true` 默认开启，百炼每个流式响应都带 usage chunk，
  本地估算兜底（cacheHit=0）只在端点不回 usage 时触发——对 DashScope 系不生效；
- 无双重计数、无分子分母错配。

**测量偏保守的两个已知因素**（非 bug，但拉低读数）：

1. **每会话第一轮必然 0% 命中**（缓存冷启动），计入 session 累计；
2. Copilot 的**辅助小请求**（会话标题生成等）prompt 小、几乎不命中，
   若其 usage chunk 被计入 session 也会摊薄平均值。
   （代码已对"无 usage 的估算路径"做了 <200 token 跳过，但 API 真实 usage 一律入账——
   这是正确行为，只是读数偏低。）

### 2.2 请求构造确定性 —— ✅ 无破坏前缀缓存的行为

百炼官方要求（显式/隐式均适用）：*"工具定义序列化为 JSON 参与缓存计算，需保证
工具列表顺序、JSON 字段顺序、字段结构逐次完全一致"*。逐项核对：

| 检查项 | 代码位置 | 结果 |
| --- | --- | --- |
| messages 构造 | `toOpenAIMessages()` | ✅ 纯确定性映射，无时间戳/随机数/会话态注入 |
| tools 数组顺序 | `options.tools.map()` | ✅ 保序透传 Copilot 给的顺序，同会话内稳定 |
| tool JSON 字段顺序 | 字面量 `{ type, function: { name, description, parameters } }` | ✅ 固定字面量，`JSON.stringify` 按字面量序输出 |
| tool_calls arguments | `typeof input === 'string' ? input : JSON.stringify(input)` | ✅ 历史消息中的 arguments 来自上一轮模型输出原样回传 |
| thinking 参数 | `enable_thinking`/`thinking_budget` 在 body 顶层 | ✅ 不在 messages/tools 前缀内，不参与缓存键 |
| max_tokens / stream_options | body 顶层 | ✅ 同上 |
| 图片 data URL | base64 编码字节级确定 | ✅（且图片在消息尾部，影响的是 miss 部分而非前缀） |

**结论：发给网关的字节流在"同会话相邻两轮"之间严格满足"前缀不变、尾部追加"
的理想缓存模式。客户端无优化空间可挖（除 §5 的显式缓存标记）。**

---

## 三、服务端机制比对（第二项任务）

来源：

- 百炼 Context Cache：`https://help.aliyun.com/zh/model-studio/context-cache`（2026-08-27 更新）
- DeepSeek：`https://api-docs.deepseek.com/guides/kv_cache`
- GLM：bigmodel.cn 平台文档

### 3.1 三家隐式缓存机制差异

| 维度 | 阿里云百炼 | 智谱 GLM | DeepSeek 官方 |
| --- | --- | --- | --- |
| 最小命中前缀 | **1024 token** | **512 token** | ~64 token block 粒度 |
| 命中性质 | **概率性**（官方原话↓） | 较确定 | **确定性**（TTL 内前缀匹配即命中） |
| TTL | 无固定期，"系统定期清理"，受调度影响 | 较长 | 数小时级，命中续期 |
| 副本路由影响 | 高（大集群，缓存不保证跨副本） | 低 | 低（会话亲和） |
| 报告口径 | cached_tokens（含 block 取整、尾部 ~10 个后端追加 token 不计） | 同左 | 精确到 block |

百炼官方文档的决定性表述（原文引用）：

> *"上下文缓存命中概率并非 100%，即使请求上下文完全一致，仍可能未命中，
> 具体命中概率由系统判定。"*
>
> *"达到最小 Token 数不代表请求必然命中缓存。实际是否命中还会受到
> 缓存生成状态、缓存有效期及**系统调度**等因素影响。"*

**这是明文的"无 SLA 概率缓存"声明** —— 与 DeepSeek 的确定性命中（同前缀 + TTL 内
≈ 100%）存在机制级差距。GLM 介于两者之间（512 门槛只有百炼一半，更容易命中短前缀）。

### 3.2 89%–94% 的定量合理性

命中率的分母是**整段 prompt**，分子是**命中的前缀**。任何多轮 agent 负载中，
每轮尾部新增内容必然 miss：

第 n 轮命中率理论上限 ≈ 已缓存前缀 / 全部 prompt
                      = (历史) / (历史 + 本轮新增 + 后端追加~10token)

典型 Copilot 会话：历史 40K–80K token，每轮新增（用户消息 + 工具结果 + 工具调用）
3K–8K → **结构性上限本来就在 90%–95% 区间**。再叠加：

- 百炼概率性 miss（调度/副本）：−1%~−5%
- 会话首轮 0%、切模型（缓存按模型隔离）、编辑重发（前缀断裂）

→ **实测 89%–94% 与"结构上限 − 概率损耗"完全吻合。**
DeepSeek 的 99%–100% 读数则部分源于其**报告口径**（block 粒度取整更宽松）
与确定性命中——同负载下它也会受结构性上限约束，只是损耗项更少。

---

## 四、判定

按你给的二分框架：

1. **Qwen 适配器有没有问题？—— 没有。** 测量正确、请求字节级确定、无任何已知的
   破坏前缀缓存的客户端行为。
2. **因此是厂商水平问题？—— 基本成立。** 百炼隐式缓存是三家之中唯一**明文声明
   概率性、无 SLA** 的实现，且最小前缀门槛（1024）是 GLM（512）的两倍。
   89%–94% 即百炼隐式缓存的正常输出，不存在"适配器拖累了厂商潜力"的情况。

---

## 五、可选优化：百炼显式缓存（唯一真正的客户端杠杆）

百炼提供 `cache_control: {"type":"ephemeral"}` 标记（OpenAI 兼容协议下 content 数组
元素级），qwen3.8-max / qwen3.8-flash / 全系支持。特性：

- **确定性命中**：命中前缀 5 分钟 TTL，每次命中重置；
- 计费：创建 125%，命中 10%（qwen3.8 系价格特例，见控制台）；
- 约束：≤4 个标记/请求；标记回溯窗口 20 个 content 块；块 ≥1024 token；
- **与隐式缓存互斥**（单请求只用一种）。

**理论收益**：在 system prompt（Copilot 注入的大段指令，同会话内稳定）末尾 +
最后一个稳定历史消息处打标记，可把"概率命中"变"确定命中"，把命中率从
89–94% 推向结构性上限（95%+）。

**成本/风险**：

1. 每轮都要重建"新增部分"的缓存块（125% 计费），高频小增量场景可能**更贵**；
2. 20 块回溯窗口：Copilot agent 一轮可产生多个 tool 消息，长工具链会把
   system 标记推出窗口 → 需要把标记放在**动态位置**（最后一条 tool 消息的
   最后一个 content 块），实现复杂度不低；
3. 修改 messages 结构（string content → 数组 content）有端点兼容面风险。

**建议（2026-08-30 更新：已实现）**：v0.7.3 起提供 `customLlm.explicitCache`
设置（`off` / `system` / `auto`，默认 `off`）。`auto` 即"系统标记 + 滚动前缀标记"
方案，仅对 DashScope 端点、官方支持显式缓存的模型、无图片请求、前缀 ≥1024 token
时生效；`tool` 消息与含 `tool_calls` 的消息不打标记。实现位于
`src/models.ts:applyExplicitCacheMarkers()`（vscode-free，9 个单测覆盖）。

---

## 附：本次调查核对过的代码位置

| 位置 | 核对内容 |
| --- | --- |
| `src/usage.ts` | UsageTurn/SessionUsage 累计口径 |
| `src/provider.ts` L1401 | `cached_tokens` 解析（服务端直采） |
| `src/provider.ts` L827 | 状态栏 hitRate 公式 |
| `src/provider.ts` L912–947 | 估算兜底路径（DashScope 不触发） |
| `src/provider.ts` L397–526 | `toOpenAIMessages` 确定性 |
| `src/provider.ts` L1233–1250 | body 组装：thinking/limit 参数均在 messages 前缀之外 |
