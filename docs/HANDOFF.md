# 项目交接：dsh-lifecycle-cache-cleaner 0.23.1

交接时间：2026-12-04。给接手的人/Agent 看。

---

## 一、这是什么

DSH（WorkBuddy）的插件包，干三件事：

1. **显存缓存清理**（最初的活）：探测本地推理引擎，清理其 KV 缓存
2. **记忆系统**：跨会话的一句话事实，注入 system prompt
3. **记录系统**：工作区日志（只追加）+ 笔记（蒸馏沉淀），不注入

仓库：`C:\Users\Admin2\.sclaw\workspace\lifecycle-cache-cleaner`
远端：`github.com/ccr-wer/dsh-Lifecycle-Cache-Cleaner`，分支 `main`
HEAD：`9582a1f`（0.23.1）｜工作树干净｜**本地领先 origin 5 个提交**
npm latest：`0.17.1`（**落后 5 个版本**，见第七节）

---

## 二、当前三个系统

### 1. 缓存清理（没动过）

- `lib/core/release-gate.js` —— 唯一的释放语义来源（UI 不重算）
- `lib/core/engine-probe.js` / `engine-lease.js` / `vram-cleaner.js`
- `lib/host/session-watcher.js` —— 监听会话，压缩后清缓存
- 工具：`lifecycle_cache_status` / `lifecycle_cache_clean`

### 2. 记忆（0.22 起无字数限制）

| 层 | 用户写 | 模型写 |
|---|---|---|
| 共享 | 直写 | **需用户确认**（`memory/pending.json`） |
| 工作区 | 直写 | **直写** |

- 存储：`memory/typed.json`
- 注入：共享 1KB / 工作区 2KB（按相关度排序）
- 工具：`lifecycle_memory_remember` / `lifecycle_memory_search` / `lifecycle_memory_propose`
- **无字数限制**（D46 撤销了 200 字软提示）

### 3. 记录（0.23 新，取代原"知识库"）

```
memory/record/<workspaceKey>/
    logs/YYYY-MM-DD.md      日志：只追加，模型主动写
    notes/index.json        笔记索引
    notes/<id>.md           笔记正文
    notes/history/<id>/     历史版本（留 20 版）
```

- **只有工作区层，没有共享层**（D47）
- **不是每轮自动写**：模型完成实质工作后才写（D47 移除了 `turn/end` 钩子）
- 注入：只注入笔记标题索引（512B / 20 条），**日志与正文永不注入**
- 工具：`record_log_append` / `record_log_read` / `record_log_search`
       `record_note_write` / `record_note_read` / `record_note_search`
- 30 天蒸馏：`logDays()` 标 `stale`，**只提示不自动删**

---

## 三、面板

侧栏 4 个入口：**会话 / 个性化 / 记忆 / 记录**

记录面板两个 tab：文档（笔记）/ 日志。

---

## 四、测试

```powershell
node --check index.js; node --check client.js
node --test --test-isolation=none      # 必须 275 项 / 273 pass / 2 skip / 0 fail
```

- **必须带 `--test-isolation=none`**，否则 spawn EPERM
- 记录系统的硬约束由 R11（正文不注入）、R12（无共享层）守着

---

## 五、本轮（0.21 → 0.23.1）做了什么

| 版本 | 提交 | 内容 |
|---|---|---|
| 0.21.0 | `07be012` | 每日日志（只追加、不注入）+ 面板 + 3 工具 |
| 0.21.1 | `af714a2` | 日志并入知识库面板（两 tab），侧栏回 4 入口 |
| 0.22.0 | `2842988` | **记忆写入取消字数限制**（撤销 D43 软提示） |
| 0.23.0 | `ff6f3c3` | **知识库→记录**：删共享层、日志改模型主动写、工具合并 `record_*` |
| 0.23.1 | `9582a1f` | 修记录面板日志页 endpoint |

设计依据见 [docs/DECISIONS.md](docs/DECISIONS.md) 的 D40–D47。

---

## 六、已删除的东西（别去找）

| 删掉的 | 原因 |
|---|---|
| `lib/core/knowledge-base.js` | 被 `record-store.js` 取代 |
| `lib/core/daily-journal.js` | 并入 `record-store.js`（`localStamp` 也搬过去了） |
| `knowledge_*` / `journal_*` 工具 | 合并成 `record_*` |
| 知识库共享层 + pending 草稿 + `/kb/pending/*` | WorkBuddy 没有这层 |
| `turn/end` / `compaction/end` 自动写日志 | 会灌满流水 |

**磁盘上的旧数据没删**：`memory/kb/`（含 `_shared`）、`memory/journal/` 还在，
代码已不读写。要不要清理由你决定。

---

## 七、待办

### 1. 发布（最先做）

本地 0.23.1，npm 上 0.17.1，**差 5 个版本、5 个提交**。

```powershell
git push origin main
# 打 tag：v0.21.0 v0.21.1 v0.22.0 v0.23.0 v0.23.1
git log --oneline origin/main~5..origin/main | ForEach-Object {
  $sha = ($_ -split ' ')[0]; $msg = ($_ -split ' ', 2)[1]
  if ($msg -match '\((\d+\.\d+\.\d+)\)') { git tag -a "v$($Matches[1])" $sha -m $msg }
}
git push origin --tags
& "D:\Program Files\nodejs\node.exe" "D:\Program Files\nodejs\node_modules\npm\bin\npm-cli.js" publish --access public
```

### 2. profile 里的版本是**手工 robocopy 覆盖**的

`C:\Users\Admin2\.dsh\profiles\desktop\node_modules\dsh-lifecycle-cache-cleaner`
不是正式安装。发 npm 后请在插件管理器里**重装一次**，让 profile 用上正式包。

### 3. 蒸馏流程（做了一半）

已有：`stale` 标记 + 工具描述里的提示。
缺：一个显式的"把旧日志蒸馏成笔记"的动作（工具或面板按钮）。

### 4. 会话内容检索（没做）

WorkBuddy 有"跨会话搜具体事件"，我们没有。
技术上可行：日志是 zstd 多帧，`decodeZstdFrames` 现成。
难点是性能（43 个会话 × 几百 KB），建议先只搜最近 N 个 + 缓存。

---

## 八、坑（都是真踩过的）

1. **PowerShell 双引号 here-string 会吃掉 JS 模板字符串里的 `${...}`**
   本轮踩了 4 次（`localStamp` 被写成 `date: '--'`）。
   **改含模板字符串的 JS 代码，用 `edit` 工具或写 .mjs 脚本，别用 `pwsh` 的 `@"..."@`。**

2. **用行号截取文件很危险**：我误删了 `web-api.js` 的文件头（注释 + import），
   最后靠 `git show HEAD:lib/host/web-api.js > 文件` 恢复后重打补丁。
   要按行改，先 `git diff` 备份，或改用字符串锚点定位。

3. **npm 在 PowerShell 被策略拦**：用 node 调 npm-cli.js。

4. **`node --test` 直接跑会 spawn EPERM**：加 `--test-isolation=none`。

5. **改了宿主侧代码必须重启 DSH**；客户端代码刷新页面即可。
   验证前先看安装目录的 `package.json` 版本号——profile 里是 npm 版本，不是本仓库。

6. **测试不要碰真实数据**：`C:\Users\Admin2\.dsh\memory\*.json`。

---

## 九、行为纪律（写给以后改这个插件的模型）

- 记忆：写**一句话/要点**，没有字数限制，但注入预算有限，别写流水账
- 记录日志：**只在完成实质工作后写**，纯问答跳过，不记搜索结果/临时路径/报错
- 记录笔记：从日志蒸馏，不是一次性写长文
- 提交前跑全量测试；改宿主侧记得重启
