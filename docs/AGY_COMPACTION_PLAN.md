# agy 压缩检查点（CHECKPOINT）处理方案

记录时间：2026-11-30。状态：已实现，默认 `--compaction replace`，旧行为保留为 `--compaction keep`。

## 问题

Antigravity 会话出现 `CHECKPOINT` 行时，旧版导入直接阻断：

```
COMPACTION_UNSUPPORTED 第 419 行包含压缩检查点（CHECKPOINT），无法确认历史淘汰边界。确认可接受后加 --best-effort。
```

本机 16 个 agy 会话中 5 个因此无法导入（共 8 个检查点，2 个会话存在链式压缩）。加 `--best-effort` 可以绕过，但做法是把摘要正文当普通消息追加，同时保留压缩前全部历史：模型会看到完整历史和这份历史的摘要，摘要开头"you have lost access to the full conversation history"在续聊时还会误导模型。

## 来源结构（已核实）

`transcript_full.jsonl` 是追加日志，压缩不删除旧行。检查点是单独一行：

```json
{"step_index":302,"source":"SYSTEM","type":"CHECKPOINT","status":"DONE",
 "created_at":"2026-11-26T10:57:25Z",
 "input_tokens":6459,"cache_read_tokens":511533,"output_tokens":8569,
 "content":"# Resuming from a compaction\n...\n# User Requests\n1. ...\n<summary>...</summary>\n# Conversation Logs\n..."}
```

- `content` 是压缩后的替换上下文：按时间顺序列出此前的全部用户请求，再加 7 段结构化摘要。
- 没有"保留消息清单"之类的机读字段，边界由该行在日志中的位置确定。
- `transcript.jsonl` 与 `transcript_full.jsonl` 行数相同，差别只在字段截断，全量历史始终可取。

### token 证据：压缩丢弃了旧上下文

| 会话 | 压缩前最近一次模型请求 | 压缩后第一次模型请求 |
|---|---|---|
| A | input 21772 + cache_read 489760 | input 23739 + cache_read 0 |
| B | input 2090 + cache_read 509675 | input 7305 + cache_read 16386 |
| C | 压缩前 cache_read 约 50 万 | input 20664 + cache_read 0 |

压缩后 cache_read 归零、总上下文回到 20k 量级，与"摘要 + 系统提示与工具定义"相符。上游是把压缩前对话整体换成摘要，不是保留尾部若干轮。

## 方案

把 `CHECKPOINT` 当作压缩边界，使用 dsh 的 surface replacement，与 Claude compact 的处理一致：

1. 原始事件全量写入，UI 中可回看完整历史。
2. 在检查点位置追加一条 `developer/message`（摘要正文），带
   `{ surfaceOp: { op: 'replace', startSeq, endSeq }, sourceEventSeqs: 替换前的活动节点 }`。
3. 替换范围排除系统提示头（node 0 只能由 `system/message` 精确重写），其余活动节点全部退役。
4. 链式压缩逐次替换，第二次替换"上一份摘要 + 其后的步骤"，只有最后一份摘要处于活动状态。
5. 转换清单记录 `stepIndex`、`replacedNodes`；`summary` 与 manifest 增加 `compactions`，含行号、`step_index`、摘要字节数、SHA256 与检查点行的输入/缓存读 token 数。

`--compaction keep` 保留旧行为：摘要作为普通消息，压缩前历史继续参与上下文，适合只想通读全部原文的场景。

### 备选方案与取舍

| 方案 | 行为 | 问题 |
|---|---|---|
| replace（采用） | 原件全留，活动上下文换成摘要 | 依赖"压缩等于整体替换"这一推断 |
| keep | 全量历史 + 摘要都进上下文 | 上下文重复、摘要措辞误导、token 翻倍 |
| 丢弃摘要 | 只保留全量历史 | 上下文远超当时，长会话可能超限，行为与原 agent 不一致 |

## 实现

- `src/agy.mjs`：`readAgy` 不再拦截 `CHECKPOINT`；`prepareAgy` 按 `compaction` 产出 `checkpoint` 项或旧的 `developer` 项，并在检查点前有未收齐工具调用时拒绝。
- `src/native.mjs`：`add()` 支持传入完整 surface 描述；新增 `checkpoint` 分支，结束当前步骤与轮次后开新轮，以 replace 语义追加 `developer/message`；统计时不计为用户或助手消息。
- `src/manager.mjs`：校验 `--compaction` 只用于 agy，把 `compactions` 带进 summary 与 manifest。
- `bin/sessions2dsh.mjs`：新增 `--compaction` 选项、帮助文本和结果摘要输出。

## 验证

- 新增 4 个测试：单检查点替换、链式检查点、`keep` 回退（`test/agy.test.mjs`），以及 `--update` 在系统头刷新与链式压缩场景下的增量追加与 CLI/batch 参数校验（`test/update.test.mjs`）。断言覆盖：预览只剩摘要与之后的消息、原始 transcript 仍在、事件计数、`verify` 前缀一致。
- 全套测试 92 个通过。
- 本机 5 个已阻断的 agy 会话重新批量导入，逐条 `verified`。

## 遗留

日志没有机读的"保留范围"字段。本方案依据摘要首句与压缩后 token 归零。如果 Antigravity 实际会在摘要之外保留最近若干步，需要上游确认或更强证据；在此之前按整体替换处理，并在清单中保留压缩元数据以便追溯。

旧版本用 `--best-effort` 导入过的 agy 压缩会话，其事件前缀与 replace 结果不同。重新导入时 `--update` 会按 `prefix-diverged` 跳过，不会自动改写；需要新语义时用 `--on-conflict new` 新建一份，或在原会话不动的前提下保留旧结果。
