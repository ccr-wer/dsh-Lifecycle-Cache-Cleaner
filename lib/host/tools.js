/**
 * 模型可调用的工具：状态、清理、记忆（提议/直写/检索）、知识库（搜索/读/写）。
 *
 * 直接用普通对象定义：`ctx.tools.register()` 只校验 `output.schema` 与 `render`，
 * 不要求经过 `defineTool()`，因此无需从宿主包 import 任何东西
 * （下面这个常量来自本仓库）。
 */
import { SHARED_WORKSPACE } from '../core/knowledge-base.js';

const OUTPUT_TEXT = {
  schema: { type: 'string' },
  render: (_args, value) => [{ type: 'text', text: String(value) }],
};

export function formatStatus(r) {
  const lines = [];
  lines.push(`本地引擎：${r.engine.state}${r.engine.code ? `（${r.engine.code}）` : ''}`);
  if (r.engine.models.length > 0) lines.push(`已加载模型：${r.engine.models.join(', ')}`);
  lines.push(`归属模式：${r.engine.ownership}`);
  lines.push(`清理闸门：${r.gate.proceed ? '放行' : '拒绝'}（${r.gate.code}）`);
  lines.push(
    `记忆：共享 ${r.memory.shared} 条 / 本工作区 ${r.memory.workspace} 条` +
      `${r.memory.truncated > 0 ? `，截断 ${r.memory.truncated} 条` : ''}`,
  );
  lines.push(`工作区记忆文档：${r.memory.workspaceDocBytes} B`);
  if (r.sessionWatcher) {
    lines.push(
      `会话监听：跟踪 ${r.sessionWatcher.tracked} 个 / 已扫描 ${r.sessionWatcher.scans} 次` +
        `${r.sessionWatcher.running ? '' : '（未运行）'}`,
    );
  }
  if (r.recentDeletions?.length > 0) {
    const last = r.recentDeletions[0];
    lines.push(
      `最近一次删除：${last.sessions.length} 个会话，` +
        `${last.released ? '已释放引擎' : `未释放（${last.code}）`}`,
    );
  }
  lines.push(`数据目录：${r.rootDir}`);
  if (r.workspaceId) lines.push(`工作区：${r.workspaceId}`);
  if (r.diagnostics.length > 0) lines.push(`诊断：${r.diagnostics.join(' | ')}`);
  return lines.join('\n');
}

export function formatCleanResult(r) {
  return r.released
    ? `已释放。${r.reason}`
    : `未释放（${r.code}）：${r.reason}`;
}

/** 提议结果的说法要让人一眼知道“还没写进去，等人确认”。 */
export function formatProposalResult(r) {
  if (!r.ok) return `提议未提交（${r.code}）：${r.reason ?? r.code}`;
  if (r.code === 'duplicate') return '已有一条完全相同的待确认提议，没有重复添加。';
  return `已提交，等待用户在「记忆」面板里确认（当前待确认 ${r.pending ?? 1} 条）。在你收到确认前，它还没有进长期记忆。`;
}

/**
 * 记忆直接写工具（分级放开）：工作区层可直接写，共享层必须转成“待确认提议”。
 *
 * 为什么这么分：工作区记忆只影响一个项目，写错了代价小；
 * 共享层会影响所有工作区，必须用户点头。
 */
export function createRememberMemoryTool(runtime) {
  return {
    name: 'lifecycle_memory_remember',
    description:
      'Store ONE short fact (a single sentence) directly into THIS workspace memory. Long content — multiple paragraphs, tables, steps, specs — belongs in the knowledge base via knowledge_write, not here: memory is injected into every prompt, so it must stay small. For scope=shared the call becomes a pending proposal the user must accept; shared memory is never written silently.',
    parameters: {
      type: 'object',
      properties: {
        text: {
          type: 'string',
          description: 'One sentence stating the fact, in the same language the user speaks.',
        },
        scope: {
          type: 'string',
          enum: ['workspace', 'shared'],
          description: 'workspace (default, written immediately) or shared (queued for user confirmation).',
        },
        workspace: {
          type: 'string',
          description: 'Absolute workspace directory path. Required when scope is workspace.',
        },
        reason: {
          type: 'string',
          description: 'Shown with the proposal when scope is shared; ignored for workspace writes.',
        },
      },
      required: ['text', 'scope'],
      additionalProperties: false,
    },
    output: OUTPUT_TEXT,
    async execute(args, exec) {
      exec?.signal?.throwIfAborted?.();
      const scope = args?.scope === 'shared' ? 'shared' : 'workspace';

      // 共享层：不直接写，转成待确认提议。
      if (scope === 'shared') {
        const result = runtime.proposals.add({
          text: args?.text,
          scope: 'shared',
          reason: args?.reason ?? '',
        });
        return `共享记忆需要用户确认。${formatProposalResult(result)}` + longMemoryHint(args?.text);
      }

      const workspaceId = String(args?.workspace ?? '').trim();
      if (!workspaceId) {
        return '未写入：scope=workspace 时必须传 workspace（工作区绝对路径）。';
      }
      const result = runtime.memory.addModelEntry({ scope: 'workspace', workspaceId, text: args?.text });
      return formatRememberResult(result) + longMemoryHint(args?.text);
    },
  };
}

/**
 * 记忆写太长时的软提示：不拒绝，但告诉模型“长内容应该放知识库”。
 *
 * 阈值 200 字符：一句话事实一般远小于它；超过基本就是多段说明/步骤了。
 */
const LONG_MEMORY_CHARS = 200;
function longMemoryHint(text) {
  const length = String(text ?? '').length;
  return length > LONG_MEMORY_CHARS
    ? `\n提示：这条有 ${length} 字符，偏长。记忆会整条进 prompt，长内容（多段、步骤、表格）建议用 knowledge_write 放进知识库。`
    : '';
}

/** 直接写入的结果说法：让模型知道是新增、去重、取代还是冲突。 */
export function formatRememberResult(r) {
  if (!r.ok) {
    const reason =
      r.code === 'empty_text'
        ? '内容为空'
        : r.code === 'workspace_required'
          ? '缺少工作区路径'
          : r.code === 'shared_requires_confirmation'
            ? '共享层必须用户确认'
            : r.code;
    return `未写入（${reason}）。`;
  }
  if (r.code === 'deduped_exact') return '已存在完全相同的条目，只刷新了更新时间。';
  if (r.code === 'superseded') return '已写入，并作为新版本取代了旧的那条（旧条目不删，只标记）。';
  if (r.code === 'conflict_recorded') return '已写入，但与另一条记忆冲突（取值不同），已在面板标记等你裁决。';
  return '已写入本工作区记忆。';
}

/**
 * 记忆检索工具：按关键词查已落库的记忆条目。
 *
 * 无向量、无 embedding：字符二元组覆盖度 + 精确子串兜底。
 * 返回里带 id，方便后续在面板里定位或让用户删除。
 */
export function createSearchMemoryTool(runtime) {
  return {
    name: 'lifecycle_memory_search',
    description:
      'Search stored memory entries by keyword (no embeddings; substring + character-bigram scoring). Returns matching entries with their ids, scope, and update time.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Keyword or phrase to look for.' },
        scope: {
          type: 'string',
          enum: ['shared', 'workspace'],
          description: 'Optional: restrict to one layer. Omit to search both.',
        },
        workspace: {
          type: 'string',
          description: 'Optional: restrict to one workspace path when scope=workspace.',
        },
        limit: { type: 'integer', description: 'Max results (1-100, default 20).' },
      },
      required: ['query'],
      additionalProperties: false,
    },
    output: OUTPUT_TEXT,
    async execute(args, exec) {
      exec?.signal?.throwIfAborted?.();
      const result = runtime.memory.search({
        query: args?.query,
        scope: args?.scope ?? null,
        workspaceId: args?.workspace ?? null,
        limit: args?.limit ?? 20,
      });
      return formatSearchResult(args?.query, result);
    },
  };
}

/** 检索结果文本：命中几条、每条是谁写的、什么时候更新。 */
export function formatSearchResult(query, r) {
  if (!r.ok) return `检索未执行（${r.code}）。`;
  if (r.total === 0) return `没有找到与「${query}」相关的记忆。`;
  const lines = [`命中 ${r.total} 条（显示 ${r.items.length} 条）：`];
  for (const item of r.items) {
    const where = item.scope === 'shared' ? '共享' : `工作区 ${item.workspaceId ?? '?'}`;
    const who = item.author === 'model' ? '模型写的' : '你写的';
    lines.push(`- [${item.id.slice(0, 8)}] ${item.text}`);
    lines.push(`  ${where} · ${who} · 更新于 ${new Date(item.updatedAt || 0).toLocaleString()}`);
  }
  return lines.join('\n');
}

/**
 * 记忆提议工具：只管“排队”，不直接写。
 *
 * 为什么不是直接写：记忆的写入口必须是用户确认过的（D15 / D25）。
 * 模型能看到的事实值得记，但它判断不了“该不该跨工作区共享”，
 * 所以这里只生成一条待确认提议，由用户在面板里点接受或拒绝。
 */
export function createProposeMemoryTool(runtime) {
  return {
    name: 'lifecycle_memory_propose',
    description:
      'Queue ONE short fact for the user to confirm before it enters long-term memory. Nothing is stored until the user accepts it in the Memory panel. For long documents use knowledge_write instead. Use scope=shared only for facts that hold in every workspace; use scope=workspace plus the absolute workspace path for anything tied to one project, port, path, or file.',
    parameters: {
      type: 'object',
      properties: {
        text: {
          type: 'string',
          description: 'One sentence stating the fact to remember, in the same language the user speaks.',
        },
        scope: {
          type: 'string',
          enum: ['shared', 'workspace'],
          description: 'shared = every workspace; workspace = only the given workspace path.',
        },
        workspace: {
          type: 'string',
          description: 'Absolute workspace directory path. Required when scope is workspace.',
        },
        reason: {
          type: 'string',
          description: 'Why this is worth remembering now (shown to the user with the proposal).',
        },
      },
      required: ['text', 'scope'],
      additionalProperties: false,
    },
    output: OUTPUT_TEXT,
    async execute(args, exec) {
      exec?.signal?.throwIfAborted?.();
      const result = runtime.proposals.add({
        text: args?.text,
        scope: args?.scope,
        workspaceId: args?.workspace ?? null,
        reason: args?.reason ?? '',
      });
      return formatProposalResult(result);
    },
  };
}

export function createStatusTool(runtime) {
  return {
    name: 'lifecycle_cache_status',
    description:
      'Report the local engine probe, the cleanup gate verdict, and how much workspace/shared memory is loaded. Read-only: writes nothing and never touches an engine.',
    parameters: {
      type: 'object',
      properties: {},
      required: [],
      additionalProperties: false,
    },
    output: OUTPUT_TEXT,
    async execute(_args, exec) {
      exec?.signal?.throwIfAborted?.();
      return formatStatus(await runtime.status());
    },
  };
}

export function createCleanTool(runtime) {
  return {
    name: 'lifecycle_cache_clean',
    description:
      'Release the local engine through the unified cleanup gate. The gate refuses whenever the engine cannot be proven present and owned; set confirm=true to actually release after a passing verdict. Re-running with confirm=false only reports the verdict.',
    parameters: {
      type: 'object',
      properties: {
        confirm: {
          type: 'boolean',
          description: 'Set true to perform the release; false only reports the gate verdict.',
        },
      },
      required: [],
      additionalProperties: false,
    },
    output: OUTPUT_TEXT,
    async execute(args, exec) {
      exec?.signal?.throwIfAborted?.();
      const result = await runtime.clean({ confirm: args?.confirm === true });
      return formatCleanResult(result);
    },
  };
}

/**
 * 知识库三件套：搜索 / 读全文 / 写入。
 *
 * 与记忆的分工：记忆只有一句话、自动进 prompt；知识库是长文档，
 * 正文**永不自动注入**，只注入标题索引，正文靠这里的工具按需取。
 */

export function createKnowledgeSearchTool(runtime) {
  return {
    name: 'knowledge_search',
    description:
      'Search this workspace knowledge base by keyword (title / tags / body). Returns doc ids, titles and a short snippet; use knowledge_read for the full text.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Keyword or phrase to look for.' },
        scope: {
          type: 'string',
          enum: ['workspace', 'shared'],
          description: 'workspace (default) searches this project; shared searches docs shared across projects.',
        },
        workspace: { type: 'string', description: 'Absolute workspace directory path. Required when scope is workspace.' },
        limit: { type: 'integer', description: 'Max results (1-50, default 10).' },
      },
      required: ['query'],
      additionalProperties: false,
    },
    output: OUTPUT_TEXT,
    async execute(args, exec) {
      exec?.signal?.throwIfAborted?.();
      const scope = args?.scope === 'shared' ? 'shared' : 'workspace';
      const workspace = scope === 'shared' ? SHARED_WORKSPACE : String(args?.workspace ?? '').trim();
      if (!workspace) return '未检索：scope=workspace 时必须传 workspace（工作区绝对路径）。';
      const result = runtime.kb.search({ workspaceId: workspace, query: args?.query, limit: args?.limit ?? 10 });
      return formatKnowledgeSearch(args?.query, result, scope);
    },
  };
}

export function createKnowledgeReadTool(runtime) {
  return {
    name: 'knowledge_read',
    description:
      'Read one knowledge-base document in full, including its body, tags, outgoing [[links]] and the list of archived history versions. Use knowledge_write with an id to publish a new version.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Document id, or a unique prefix of it.' },
        scope: {
          type: 'string',
          enum: ['workspace', 'shared'],
          description: 'workspace (default) or shared.',
        },
        workspace: { type: 'string', description: 'Absolute workspace directory path. Required when scope is workspace.' },
      },
      required: ['id'],
      additionalProperties: false,
    },
    output: OUTPUT_TEXT,
    async execute(args, exec) {
      exec?.signal?.throwIfAborted?.();
      const scope = args?.scope === 'shared' ? 'shared' : 'workspace';
      const workspace = scope === 'shared' ? SHARED_WORKSPACE : String(args?.workspace ?? '').trim();
      if (!workspace) return '未读取：scope=workspace 时必须传 workspace（工作区绝对路径）。';
      return formatKnowledgeDoc(runtime.kb.read(workspace, args?.id));
    },
  };
}

export function createKnowledgeWriteTool(runtime) {
  return {
    name: 'knowledge_write',
    description:
      'Create or update a knowledge-base document (long text lives HERE, not in memory): paragraphs, tables, step-by-step procedures, specs. Memory is for one-sentence facts only. Updating archives the previous body as a history version. Use [[Title]] inside the body to link other docs.',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Document title (unique within the workspace, max 120 chars).' },
        body: { type: 'string', description: 'Markdown body (max 64KB). Use [[Title]] for links.' },
        tags: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional tags (max 8).',
        },
        id: { type: 'string', description: 'Existing document id to update; omit to create a new one.' },
        scope: {
          type: 'string',
          enum: ['workspace', 'shared'],
          description:
            'workspace (default) writes immediately; shared does NOT write — it queues a draft the user must accept in the Knowledge panel.',
        },
        workspace: { type: 'string', description: 'Absolute workspace directory path. Required when scope is workspace.' },
      },
      required: ['title'],
      additionalProperties: false,
    },
    output: OUTPUT_TEXT,
    async execute(args, exec) {
      exec?.signal?.throwIfAborted?.();
      // 共享层：不直接写，转成待确认草稿（与记忆的 propose 规则一致）。
      if (args?.scope === 'shared') {
        const queued = runtime.kb.propose({ title: args?.title, body: args?.body ?? '', tags: args?.tags ?? null });
        return formatKnowledgePropose(queued);
      }
      const workspace = String(args?.workspace ?? '').trim();
      if (!workspace) return '未写入：scope=workspace 时必须传 workspace（工作区绝对路径）。';
      const result = runtime.kb.write({
        workspaceId: workspace,
        id: args?.id ?? null,
        title: args?.title,
        body: args?.body ?? '',
        tags: args?.tags ?? null,
      });
      return formatKnowledgeWrite(result);
    },
  };
}

/** 检索结果文本。 */
export function formatKnowledgeSearch(query, r, scope = 'workspace') {
  if (!r.ok) return `检索未执行（${r.code}）。`;
  if (r.total === 0) return `知识库里没有找到与「${query}」相关的文档。`;
  const where = { title: '标题', tags: '标签', body: '正文' };
  const layer = scope === 'shared' ? '共享知识库' : '本工作区知识库';
  const lines = [`${layer}命中 ${r.total} 篇（显示 ${r.items.length} 篇）：`];
  for (const doc of r.items) {
    lines.push(`- [${doc.id.slice(0, 8)}] ${doc.title}${doc.versions > 1 ? `（${doc.versions} 版）` : ''}`);
    if (doc.tags?.length) lines.push(`  标签：${doc.tags.join(', ')}`);
    if (doc.snippet) lines.push(`  摘要：${doc.snippet}`);
    lines.push(`  命中${where[doc.matchedIn] ?? '内容'} · 更新于 ${new Date(doc.updatedAt || 0).toLocaleString()}`);
  }
  return lines.join('\n');
}

/** 单篇文档的完整视图。 */
export function formatKnowledgeDoc(r) {
  if (!r.ok) return r.code === 'not_found' ? '没有找到这篇文档（id 不对或已删除）。' : `读取失败（${r.code}）。`;
  const doc = r.doc;
  const lines = [`[${doc.id.slice(0, 8)}] ${doc.title}`];
  if (doc.tags?.length) lines.push(`标签：${doc.tags.join(', ')}`);
  if (doc.links?.length) lines.push(`链接：${doc.links.map((t) => `[[${t}]]`).join(' ')}`);
  lines.push(`版本：${doc.versions ?? 1} · 更新于 ${new Date(doc.updatedAt || 0).toLocaleString()}`);
  if (r.versions?.length) lines.push(`历史版本：${r.versions.slice(0, 5).join(', ')}${r.versions.length > 5 ? ' …' : ''}`);
  lines.push('— 正文 —');
  lines.push(doc.body || '（空文档）');
  return lines.join('\n');
}

/** 共享层提议结果：明确“还没写进去，等人确认”。 */
export function formatKnowledgePropose(r) {
  if (!r.ok) {
    const reason =
      r.code === 'empty_title'
        ? '标题为空'
        : r.code === 'body_too_large'
          ? `正文超过 ${r.limit} 字节，请拆成多篇`
          : r.code;
    return `共享文档未提交（${reason}）。`;
  }
  return (
    `已提交到共享知识库的待确认队列（草稿「${r.draft.title}」，` +
    `${Buffer.byteLength(r.draft.body, 'utf8')} 字节）。` +
    '在你收到确认前，它还没有进共享知识库。'
  );
}

/** 写入结果文本。 */
export function formatKnowledgeWrite(r) {
  if (!r.ok) {
    const reason =
      r.code === 'empty_title'
        ? '标题为空'
        : r.code === 'ambiguous'
          ? `这个 id 前缀命中了多篇文档（${(r.ids ?? []).map((id) => id.slice(0, 8)).join(', ')}），请用更长的 id`
          : r.code === 'title_exists'
            ? `同工作区已有同名文档（id ${r.id}），改用那个 id 更新`
            : r.code === 'body_too_large'
              ? `正文超过 ${r.limit} 字节，请拆成多篇`
              : r.code === 'not_found'
                ? '要更新的 id 不存在'
                : r.code;
    return `未写入（${reason}）。`;
  }
  return r.code === 'created'
    ? `已创建文档 [${r.doc.id.slice(0, 8)}]「${r.doc.title}」（${r.doc.bytes} 字节）。`
    : `已更新文档 [${r.doc.id.slice(0, 8)}]「${r.doc.title}」，旧正文已存为历史版本（当前第 ${r.doc.versions} 版）。`;
}

/**
 * 每日日志三件套：写一条 / 读某天 / 按关键词查。
 *
 * 日志是**只追加**的流水账：不注入 prompt，只供回看「什么时候做了什么」。
 * 记忆管「知道什么」，知识库管「整理过什么」，日志管「发生过什么」。
 */

export function createJournalAppendTool(runtime) {
  return {
    name: 'journal_append',
    description:
      'Append one line to this workspace daily journal (append-only; records what happened, never edited). Not injected into the prompt. Use it for progress notes like "迁移了 X" or "决定不做 Y"; use memory for durable facts and knowledge_write for long documents.',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'One short line to record (max 500 chars).' },
        source: {
          type: 'string',
          description: 'Optional tag such as manual / decision / blocker (default: manual).',
        },
        workspace: { type: 'string', description: 'Absolute workspace directory path. Required.' },
      },
      required: ['text', 'workspace'],
      additionalProperties: false,
    },
    output: OUTPUT_TEXT,
    async execute(args, exec) {
      exec?.signal?.throwIfAborted?.();
      const workspace = String(args?.workspace ?? '').trim();
      if (!workspace) return '未记录：必须传 workspace（工作区绝对路径）。';
      const result = runtime.journal.append({
        workspaceId: workspace,
        text: args?.text,
        source: String(args?.source ?? 'manual').slice(0, 24),
      });
      return formatJournalAppend(result);
    },
  };
}

export function createJournalReadTool(runtime) {
  return {
    name: 'journal_read',
    description:
      "Read this workspace daily journal: one day's entries when date is given, otherwise the list of days that have entries plus the most recent day.",
    parameters: {
      type: 'object',
      properties: {
        date: { type: 'string', description: 'YYYY-MM-DD. Omit to get the day list + latest day.' },
        workspace: { type: 'string', description: 'Absolute workspace directory path. Required.' },
      },
      required: ['workspace'],
      additionalProperties: false,
    },
    output: OUTPUT_TEXT,
    async execute(args, exec) {
      exec?.signal?.throwIfAborted?.();
      const workspace = String(args?.workspace ?? '').trim();
      if (!workspace) return '未读取：必须传 workspace（工作区绝对路径）。';
      return formatJournalRead(
        runtime.journal.readDay(workspace, args?.date),
        runtime.journal.days(workspace),
        Boolean(args?.date),
      );
    },
  };
}

export function createJournalSearchTool(runtime) {
  return {
    name: 'journal_search',
    description:
      'Search the workspace daily journal by keyword across all days. Returns date + line pairs, newest day first.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Keyword or phrase.' },
        limit: { type: 'integer', description: 'Max lines (1-100, default 20).' },
        workspace: { type: 'string', description: 'Absolute workspace directory path. Required.' },
      },
      required: ['query', 'workspace'],
      additionalProperties: false,
    },
    output: OUTPUT_TEXT,
    async execute(args, exec) {
      exec?.signal?.throwIfAborted?.();
      const workspace = String(args?.workspace ?? '').trim();
      if (!workspace) return '未检索：必须传 workspace（工作区绝对路径）。';
      return formatJournalSearch(args?.query, runtime.journal.search({
        workspaceId: workspace,
        query: args?.query,
        limit: args?.limit ?? 20,
      }));
    },
  };
}

/** 追加结果。 */
export function formatJournalAppend(r) {
  if (!r.ok) {
    return r.code === 'empty_text' ? '未记录：内容为空。' : `未记录（${r.code}）。`;
  }
  return r.deduped ? '今天已经有同样的记录了，没有重复追加。' : `已记入 ${r.date} 的日志。`;
}

/** 读取结果：带日期时给全文，不带时给日期清单 + 最近一天。 */
export function formatJournalRead(day, days, explicitDate) {
  if (explicitDate) {
    return day.text ? day.text : `${day.date} 没有日志。`;
  }
  if (days.length === 0) return '这个工作区还没有任何日志。';
  const lines = [`有日志的日期（共 ${days.length} 天）：${days.map((d) => d.date).join(', ')}`];
  lines.push('');
  lines.push(`— ${day.date} —`);
  lines.push(day.text || '（空）');
  return lines.join('\n');
}

/** 检索结果。 */
export function formatJournalSearch(query, r) {
  if (!r.ok) return `检索未执行（${r.code}）。`;
  if (r.items.length === 0) return `日志里没有找到与「${query}」相关的记录。`;
  const lines = [`命中 ${r.items.length} 条：`];
  for (const item of r.items) lines.push(`- ${item.date} ${item.line}`);
  return lines.join('\n');
}
