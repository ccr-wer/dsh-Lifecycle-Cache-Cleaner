# dsh-memory-desk

> 0.29.0 起改名 **dsh-memory-desk**（旧名 `dsh-lifecycle-cache-cleaner`）。现在只做
> **会话管理 + 长期记忆 + 个性化**，和「缓存清理」无关了。

DSH 的**会话管理 + 长期记忆 + 个性化**插件：

1. **会话** —— 会话目录越攒越多，得能看见、能安全地删、能反悔。
2. **记忆** —— 让模型有地方长期记住约定，也真的会查。
3. **个性化** —— 你怎么被称呼、用什么语气、这个项目有什么约定，写一次以后自动带上。

0.29.0 起不再做本地模型 KV 缓存的探测与清理（D55）。本包只保留会话管理、记忆与个性化；
需要本地模型缓存清理，请用下一节推荐的姐妹插件。

## 想清理本地模型缓存？

请用**同一作者（ccr-wer）的另一个插件**：[dsh-local-review-loop](https://github.com/ccr-wer/dsh-local-review-loop)。
它在本地模型这块体系更全面：动态端口扫描 Ollama / llama.cpp、设置页一键清理本地 KV 缓存、
`local_cache_clean` 工具，还能用本地模型执行、由当前会话模型验收。
本地模型缓存相关的需求都交给它，本插件不再重复实现。

> 仓库：<https://github.com/ccr-wer/dsh-local-review-loop>

## 安装

要求 Node >= 18.17。

本包是可安装的 DSH 组合包：`package.json` 声明 `dsh.bundle.patch`，
`cordis.patch.yml` 插入一行插件条目，入口 `index.js` 导出 `apply(ctx, config)`。

```text
Plugins → Add plugin → 选本目录
# 或让插件管理器执行 install_bundle
```

装上后无需重启 DSH：工具与三个侧栏入口都是热挂载的。
如果界面没刷新出来，刷新一次页面即可。

## 功能总览

| 能力 | 在哪 | 一句话 |
|---|---|---|
| 会话面板 | 侧栏底部 → **会话** | 会话清单 + 标题 + 删除（移到回收站，可反悔） |
| 个性化 | 侧栏底部 → **个性化** | 称呼 / 名字 / 风格 / 长期指令 / 人设，**只有你能写** |
| 记忆面板 | 侧栏底部 → **记忆** | 共享 + 每个工作区一组，模型提议、你点头才落库 |
| `lifecycle_memory_propose` | 模型调用 | 写入提议：只进「待确认」队列，你接受才落库 |
| `lifecycle_memory_remember` | 模型调用 | **工作区层可直接写，无字数限制**；共享层自动转成待确认提议（同样无字数限制） |
| `lifecycle_memory_search` | 模型调用 | 搜索记忆：字面打分永远可用，配了 embedding 源才加语义相似度；默认查共享层 + 当前工作区 |
| `lifecycle_memory_edit` | 模型调用 | 按注入里的 `[短id]` 改写一条记忆；新版本 `supersedes` 旧的（旧版本留档）；共享层转待确认提议 |
| `lifecycle_memory_forget` | 模型调用 | 按 `[短id]` 忘掉一条：只打标记、留审计痕迹，不再注入和检索；共享层转待确认 |
| 记忆检索 | 自动 | 注入时按当前问题排序；预算挤掉的条数在面板里可见，并被提示去搜 |
| 记忆注入 | 自动 | 共享层进全局 prompt，工作区层按会话 cwd 注入；条目带 `[短id]` 让模型能直接改写 / 忘掉；始终附带使用说明 |

## 界面

### 侧栏「会话」

```text
会话（删除 = 移到回收站）
--C-Users-…-default-workspace--
  测试称呼提问
  session-37681fcd · 最后活动 2026/11/22 19:45:22 · 56.7 KB        [删除]
  根据交接文档完成任务
  session-9daf7f36 · 最后活动 2026/11/22 19:44:55 · 2.3 MB
  最近 2 分钟内被写过，暂不允许删除                                 [删除(禁用)]
```

**标题**从会话日志的 `session/title` 事件读（拼接 zstd 帧按帧解，取 `seq` 最大的那个）；
读不到就显示短 id。列表里永远带短 id，方便和 URL、日志对得上。

**目录名有两种**：本机新建是 `session-<uuid>`，**从 App 消息历史导入的会话是裸 `<uuid>`**。
两种都认——只认前者会把整批导入的会话当成“磁盘上没有”，在面板里看不见，
还会被误报成「失效记录」。

**删除是移动，不是抹掉**：

| 步骤 | 做什么 |
|---|---|
| 1 | 目录 `rename` 到 `lifecycle-cache/trash/<时间戳>__<工作区>__session-<id>/`，搬回即可恢复 |
| 2 | 两道护栏：拒绝当前会话；最近 `sessionDeleteMinIdleMs`（默认 **2 分钟**）内写过的一律拒绝 |
| 3 | 摘掉宿主工作区索引（`workspace.json` 的 `sessionIds`）+ 删投影缓存，否则侧栏还会显示 |
| 4 | 通知客户端移除该行（`api-session/removed`），并刷新会话/工作区列表 |

删除会话不再触发任何本地模型 / 缓存清理（0.29.0 起）。

路径只认 uuid：`session-<id>` 的 id 必须是 uuid 形状，目标必须真的在 `sessions/` 根下。

如果历史遗留了「索引里有、磁盘上没有」的会话，面板顶部会出现
「导航页还有 N 条失效记录」，点「清理失效记录」即可摘掉（`POST /sessions/repair`，幂等）。

### 侧栏「个性化」

| 字段 | 说明 | 上限 |
|---|---|---|
| 它怎么称呼你 | `userName` | 60 字符 |
| 它叫什么名字 | `assistantName` | 60 字符 |
| 回复风格 | `style`：默认 / 简洁 / 详细 | 枚举 |
| 长期指令 | `instructions`，每次对话生效 | 4000 字符 |
| 人设 | `persona`：身份、性格、表达方式 | 4000 字符 |

**模型没有任何写入口**：没有对应工具，也没有模型能调的 HTTP 方法。这样“它怎么称呼你”
不会自己漂移。保存后渲染成一段 prompt；**全空时不生成任何内容**，不占预算。

### 侧栏「记忆」

```text
▾ 共享记忆（所有工作区共享）                  3 条 · 1 条待确认
    写一条要记住的事实…                        [添加]
    模型建议写入（等你确认）
    │  部署前必须跑完整测试套件   理由：跨仓库通用      [接受] [拒绝]
    └ 发布前必须跑完整测试套件  你写的 · 更新于 …      [删除]
▸ alpha                                       0 条
▸ default-workspace                           2 条
```

- **工作区组自动出现**：来自宿主 `workspaceRegistry`，新建项目被 DSH 登记后就会多一组；
  再并上 `typed.json` 里已出现过的工作区（历史数据不丢）。面板开着时每 5 秒静默重拉一次。
- **组名**：优先用宿主登记的工作区标题，没有才用路径最后一段；重名补父目录
  （`default-workspace (one)`），悬停显示完整路径。
- **只有条目，没有整段文档编辑器**：文档不参与注入，写进去模型也读不到（D28）。
- **上次注入可见**：面板顶部显示「上次注入：共享 3/3 条 · 工作区 5/8 条」，
  被预算挤掉的条目标黄提示——记了却没生效，一眼能看出来。
- **面板内检索**：顶部搜索框边打边筛（本地过滤，不发请求），命中数直接显示；
  清空就恢复全量。模型侧还有 `lifecycle_memory_search` 工具可以按关键词查。

谁写、写到哪：

| 谁 | 入口 | 归属 |
|---|---|---|
| 用户 | 面板「添加」 | 哪个组就写哪个组 |
| 用户 | 面板「接受」 | 提议自带的目标 |
| 模型（工作区） | `lifecycle_memory_remember` | **直接写**，作者记成 `model` |
| 模型（共享） | `lifecycle_memory_remember` / `lifecycle_memory_propose` | 转成待确认提议，你接受才落库 |

提议参数：`text`、`scope`（`shared` / `workspace`）、`workspace`（仅当宿主不给会话目录时的兜底）、
`reason`。同一目标下相同文本只排一条；队列上限 50；工作区提议缺路径直接拒收。

## 配置

```yaml
- id: memory-desk
  name: 'dsh-memory-desk'
  config:
    rootDir: 'C:\\Users\\you\\.dsh'   # 不填则取 DSH_HOME，再退到 ~/.dsh
    sessionsDir: ...                  # 不填 = <rootDir>/sessions
    workspaceId: ...                  # 可选的兜底工作区（拿不到具体工作区时用）
    sessionDeleteMinIdleMs: 120000    # 最近 2 分钟有写入就拒绝删除；0 = 关掉
    promptBytes: 0                    # 0 = 关掉注入预算（全量注入，由模型动态整理）；不填 = 共享 1KB / 工作区 2KB
    promptBudget:                     # 也可用这个精确指定（优先于 promptBytes）
      sharedBytes: 1024
      workspaceBytes: 2048
    embedding:                        # 可选：向量检索增强（D57）；没配就纯字面检索
      model: nomic-embed-text         # 必填；只填这一项则按下面 ollama 默认地址
      kind: ollama                    # ollama（默认）| openai（OpenAI 兼容 /v1/embeddings）
      baseUrl: http://127.0.0.1:11434
      # apiKey: sk-...                 # openai 时用
      # timeoutMs: 5000
```

0.29.0 起不再读取 `ownership` / `engine` / `releaseOnDelete` / `releaseOnCompact` /
`compactDebounceMs` / `watchIntervalMs` / `watchSessions`——旧配置里留着也不生效。

### 向量检索与动态编辑（0.30.0）

- **可选，不强依赖**：`config.embedding` 不配就是纯字面检索（字符 bigram + 精确子串），
  和以前完全一样；配了才会调 embedding 源。调用失败 / 超时 → 静默退回字面，不报错。
- **两个源**：`ollama`（默认，`POST /api/embed` 批量，失败退回旧版 `/api/embeddings`）；
  `openai`（兼容 `POST /v1/embeddings`）。
- **只用来排序 / 召回**：字面匹配永远保留，语义只补“换说法”的命中；写入去重还是字面规则，
  不依赖 embedding。向量缓存落 `<rootDir>/memory/embeddings.json`，带 `kind:model` 指纹，
  换模型整批作废重算。
- **条数不再等于预算浪费**：注入的每条记忆开头带 `[短id]`（如 `[83ee25fc]`），
  模型可直接 `lifecycle_memory_edit` 改写过时条目（旧版本留档）、`lifecycle_memory_forget`
  忘掉无用条目（只打标记、留审计痕迹），共享层仍需你在面板点头。
  `promptBytes: 0` 可关掉截断让全部条目进 prompt——配合动态编辑，不需要预算挤掉。

## HTTP 接口

全部同源、owner-only：路由注册为 `auth: 'required'`，处理器用宿主传入的 Peer 判断
`principal.kind === 'owner'`；旧宿主才回退到 `connection.admit`。

| 方法 | 路径 | 作用 |
|---|---|---|
| `GET` | `/memory-desk/api/sessions` | 会话清单 + `minIdleMs` + `orphans` |
| `POST` | `/memory-desk/api/sessions/delete` | `{ id, confirm: true, currentSessionId? }` |
| `POST` | `/memory-desk/api/sessions/repair` | 摘掉「索引有、目录没了」的失效记录 |
| `GET` | `/memory-desk/api/profile` | 读用户设定 + 风格枚举 |
| `PUT` | `/memory-desk/api/profile` | 保存（合并式，校验失败不落盘） |
| `GET` | `/memory-desk/api/memory` | 共享组 + 工作区组 + 待确认提议 + 预算 |
| `POST` | `/memory-desk/api/memory/entry` | `{ scope, workspaceId?, text }` |
| `POST` | `/memory-desk/api/memory/entry/remove` | `{ id, confirm: true }`（可恢复被取代版本） |
| `POST` | `/memory-desk/api/memory/pending/accept` | `{ id }` 接受提议 |
| `POST` | `/memory-desk/api/memory/pending/reject` | `{ id }` 拒绝提议 |
| `PUT` | `/memory-desk/api/memory/doc` | `{ workspaceId, text }`（UI 不暴露，留给库/手工） |
| `POST` | `/memory-desk/api/memory/doc/archive` | `{ workspaceId, confirm: true }`（同上） |

已移除：`GET /status`、`POST /clean`。

## 数据放在哪

| 内容 | 路径 |
|---|---|
| 用户设定 | `<rootDir>/lifecycle-cache/profile.json` |
| 记忆条目 | `<rootDir>/memory/typed.json` |
| 待确认提议 | `<rootDir>/memory/pending.json` |
| 向量缓存 | `<rootDir>/memory/embeddings.json`（带 `kind:model` 指纹，换模型整批作废） |
| 工作区文档 | `<rootDir>/memory/workspaces/<key>.md` |
| 文档归档 | `<rootDir>/memory/.archive/` |
| 删除的会话 | `<rootDir>/lifecycle-cache/trash/` |

**记忆两层，写入权限不同**：

- 归属由程序裁决：模型给的是建议，命中本地绑定信号（盘符路径、POSIX 绝对路径、
  `localhost:port`、端口号、文件后缀）就强制落工作区；
- 写入前去重（相似度 0.9）：完全相同只刷新时间；高相似则新条目 `supersedes` 旧的，
  旧条目不删；骨架相同但数字全不同则互标 `conflict`，等你裁决；
- 同一事实在 ≥2 个工作区被独立确认后，自动复制一份到共享层；
- 注入预算：默认共享 1KB / 工作区 2KB，超出截断并计数（不静默丢）；
  `promptBytes: 0` 可关掉（全量注入，配合下面的动态编辑）。

**注入按会话走**：共享层进全局 prompt section；工作区层按**会话自己的 cwd** 给每个 agent
注册一段 scoped section，所以 A 项目的条目不会出现在 B 项目的对话里。

**注入顺序按当前问题排**：插件记住该工作区最近一条用户消息，
用字符二元组覆盖度给条目打分——被这条消息问到的地方多的排前面，完全无关的按时间兜底；
配了 `embedding` 源时额外用向量相似度补“换说法”的命中（失败静默退回字面）。
条目多到预算放不下时，面板会显示丢弃了几条，
注入文本里也会写明「另有 N 条超出预算未注入，可用 `lifecycle_memory_search` 按关键词检索」。
模型侧的固定使用说明（`MEMORY_GUIDANCE`，D54）每轮都会注入，零条记忆时也在。

## 目录结构

| 路径 | 职责 |
|---|---|
| `index.js` | 插件入口：注册五个记忆工具、记忆注入、会话/个性化/记忆面板的 HTTP 面 |
| `client.js` | Client 半边：三个侧栏面板（React + 主题变量，无宿主 Client 包） |
| `cordis.patch.yml` | 组合包 patch：插入一行插件条目 |
| `lib/host/runtime.js` | 运行时：记忆文本与面板数据，个性化 / 提议存储 |
| `lib/host/tools.js` | 五个记忆工具定义与文本渲染 |
| `lib/host/web-api.js` | UI 的 HTTP 面：认证 → 路由 |
| `lib/host/session-store.js` | 会话清单与「移到回收站」：uuid 收敛、空闲窗口、占用检测、标题读取 |
| `lib/host/profile-store.js` | 用户设定：校验、原子写、渲染 prompt 片段 |
| `lib/host/proposal-store.js` | 模型提议队列：去重、上限、接受/拒绝 |
| `lib/core/memory-store.js` | 记忆条目：归属裁决 / 消重 / 升级 / 注入预算 / 检索 |
| `lib/core/embeddings.js` | 可选向量检索：embedding 源适配 / 缓存 / 余弦相似（D57） |
| `lib/core/workspace-memory.js` | 工作区整段文档存储（不注入；UI 不暴露，留给库/手工接口） |
| `lib/core/atomic.js` | 原子写 + rename 重试（Windows 瞬时锁） |

0.29.0 删除了：`adapters/`、`cleaner.js`、`session-deleter.js`、`worklog.js`、
`lib/core/release-gate.js`、`ownership.js`、`engine-probe.js`、`vram-cleaner.js`、
`engine-lease.js`、`lib/host/compaction-hook.js`、`session-watcher.js` 等整条本地模型清理链路。

## 测试

```bash
node --test --test-isolation=none   # 153 项，153 pass / 0 skip
```

覆盖：M/N 记忆归属与消重，G 写入/检索/使用说明，Q 注入排序与丢弃可见，H 宿主接入，
W 会话 HTTP 接口与回收站，Z 会话存储，R/F 用户设定，Y/J 记忆面板与提议队列，
VEC/EDIT 向量检索与动态编辑，U web 传输层（认证 / 路由 / 错误），C Client 半边。

> 界面验收分两半：`node --test` 只证明接线与文案；卡片是否真的长在页面上，
> 必须在装好的界面里看。

更多取舍见 [`docs/DECISIONS.md`](docs/DECISIONS.md)（0.29.0 看 **D55 / D56**，0.30.0 看 **D57**）。

MIT © ccr-wer
