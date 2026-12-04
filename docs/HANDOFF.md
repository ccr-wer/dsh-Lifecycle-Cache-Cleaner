# 项目交接：dsh-lifecycle-cache-cleaner 0.24.0

交接时间：2026-12-04。**本文取代之前的 HANDOFF，以此为准。**

---

## 一、项目是什么

DSH（WorkBuddy）插件，三件事：

1. **缓存清理**：探测本地推理引擎，清 KV 缓存（最初的活，现今未动）
2. **记忆**：跨会话一句话事实，注入 system prompt
3. **记录**：工作区日志（只追加）+ 笔记（蒸馏沉淀），不注入

仓库 `<仓库根目录>`，
远端 `github.com/ccr-wer/dsh-Lifecycle-Cache-Cleaner`，分支 `main`。

| 项 | 值 |
|---|---|
| HEAD | `0e24aff`（0.24.0） |
| 远端 | `e90e904`（0.23.2）→ **本地领先 1 个提交** |
| npm latest | 0.17.1（落后 8 个版本） |
| 测试 | 282 项 / 280 pass / 2 skip / 0 fail |

---

## 二、三层存储（当前结构）

```
memory/
    typed.json                    记忆（共享 + 工作区，注入 prompt）
    pending.json                  共享记忆待确认
    record/<workspaceKey>/
        logs/YYYY-MM-DD.md        日志：只追加，模型主动写
        notes/index.json          笔记索引
        notes/<id>.md             笔记正文
        notes/history/<id>/       历史版本（留 20 版）
```

| | 记忆 | 日志 | 笔记 |
|---|---|---|---|
| 注入 | ✅ 全量（共享 1KB / 工作区 2KB） | ❌ | ❌（只注入标题索引 512B / 20 条） |
| 形态 | 一句话事实/规则 | 一行流水 | Markdown ≤64KB，有版本、`[[互链]]` |
| 共享层 | ✅（模型写需你确认） | ❌ | ❌ |
| 谁写 | 模型（工作区直写） | 模型完成实质工作后 | 模型从日志蒸馏 |

**注入硬约束**：日志和笔记正文**永不进 prompt**（R11 守着）。

---

## 三、分流硬规则（0.24.0 新增，最重要）

见 [docs/TRIAGE.md](docs/TRIAGE.md)。**按顺序问，第一个「是」就是目的地：**

> 1. **不遵守就会做错事** → 记忆
> 2. **发生过什么、以后按时间回看** → 日志
> 3. **成体系、要查时能查到** → 笔记

- 三层**互斥**；同一件事可分三层写，但内容不重复（结论 / 步骤 / 经过）
- **笔记从日志蒸馏，不凭空写**
- 拒写清单：搜索结果、临时路径、报错原文、一次性试错、密钥 —— 三层都不写

判据原文已写进工具 `description`，由 T1–T3 守着。

---

## 四、工具（11 个）

| 组 | 工具 |
|---|---|
| 缓存 | `lifecycle_cache_status` / `lifecycle_cache_clean` |
| 记忆 | `lifecycle_memory_remember` / `lifecycle_memory_search` / `lifecycle_memory_propose` |
| 日志 | `record_log_append` / `record_log_read` / `record_log_search` |
| 笔记 | `record_note_write` / `record_note_read` / `record_note_search` |

面板：侧栏 4 入口（会话 / 个性化 / 记忆 / 记录），记录面板两 tab（笔记 / 日志）。

---

## 五、测试

```powershell
node --check index.js; node --check client.js
node --test --test-isolation=none    # 必须 282 / 280 / 2 / 0
```

必须带 `--test-isolation=none`，否则 spawn EPERM。

关键用例：R11（正文不注入）、R12（记录无共享层）、T1–T7（分流判据）。

---

## 六、待办

1. **发布**：本地 0.24.0，npm 0.17.1。

```powershell
git push origin main
git tag -a v0.24.0 0e24aff -m "feat: 分流硬规则 (0.24.0)"
git push origin v0.24.0
& "D:\Program Files\nodejs\node.exe" "D:\Program Files\nodejs\node_modules\npm\bin\npm-cli.js" publish --access public
```

2. **profile 转正**：`<profile>/node_modules/dsh-lifecycle-cache-cleaner`
   现在是手工 robocopy 的副本，发 npm 后在插件管理器**重装一次**。
3. **蒸馏流程**：只有 `stale` 标记和工具描述提示，缺一个显式"把旧日志蒸馏成笔记"的动作。
4. **会话内容检索**：未做。zstd 多帧解析现成（`decodeZstdFrames`），难点是性能。

---

## 七、坑（真踩过的）

1. **PowerShell here-string 会吃掉 JS 模板字符串的 `${...}`** —— 踩了 4 次，最严重把 `localStamp()` 写成 `date: '--'`。
   **改含模板字符串的 JS，用 `edit` 工具或写 .mjs 脚本，别用 `pwsh`。**
2. **按行号截取文件很危险** —— 误删过 `web-api.js` 文件头，靠 `git show HEAD:` 恢复。
   要按行改，先备份或改用字符串锚点。
3. **`git reset` 会连工作区改动一起回退** —— 提交流失过一次（靠 reflog 捞回）。
4. **npm 在 PowerShell 被拦**：用 node 调 npm-cli.js。
5. **改宿主侧必须重启 DSH**；客户端刷新页面即可。验证前先看安装目录 `package.json` 版本。
6. **别在项目里写探索笔记**：只留 README / DECISIONS / TRIAGE / HANDOFF / 技术参考。

---

## 八、行为纪律

- **记忆**：只写"不知道就会做错事"的内容，无字数限制但别写流水账
- **日志**：只在完成实质工作后写，纯问答跳过
- **笔记**：从日志蒸馏，不是一次性写长文
- 提交前跑全量测试；改宿主侧记得重启
