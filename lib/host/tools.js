/**
 * 模型可调用的工具：状态、清理、记忆（提议/直写/检索）、记录（日志/笔记）。
 *
 * 直接用普通对象定义：`ctx.tools.register()` 只校验 `output.schema` 与 `render`，
 * 不要求经过 `defineTool()`，因此无需从宿主包 import 任何东西。
 */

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
      'Store a fact or key point directly into THIS workspace memory (no confirmation needed). TRIAGE RULE: write to memory only when not knowing this would make you do the wrong thing next session — constraints, environment facts, hard rules, long-term preferences. Procedures belong in record_note_write; single events belong in record_log_append. No length limit, but keep it a fact, not a transcript. For scope=shared the call becomes a pending proposal the user must accept; shared memory is never written silently.',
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
        return `共享记忆需要用户确认。${formatProposalResult(result)}`;
      }

      const workspaceId = String(args?.workspace ?? '').trim();
      if (!workspaceId) {
        return '未写入：scope=workspace 时必须传 workspace（工作区绝对路径）。';
      }
      const result = runtime.memory.addModelEntry({ scope: 'workspace', workspaceId, text: args?.text });
      return formatRememberResult(result);
    },
  };
}

/**
 * 记忆写入**不再**按长度做软提示。
 *
 * 曾经的 200 字符阈值 + “长内容改用 knowledge_write”在 0.22 被移除：
 * 记忆写入本就没有字数限制（真正进 prompt 的量由注入预算控制），
 * 提示只会让模型误以为不该写长条目。见 docs/LOCAL-MEMORY-PLAN.md。
 */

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
      'Queue a fact for the user to confirm before it enters long-term memory. Nothing is stored until the user accepts it in the Memory panel. No length limit. Use scope=shared only for facts that hold in every workspace; use scope=workspace plus the absolute workspace path for anything tied to one project, port, path, or file.',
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
 * 记录三件套（只有工作区层，没有共享层）：
 *
 *   日志：record_log_append / record_log_read / record_log_search
 *   笔记：record_note_write / record_note_read / record_note_search
 *
 * 写入纪律（写进工具描述，模型照着做）：
 *   - **不是每轮都写**。只在完成有跨会话价值的实质工作后写（建站、修 bug、
 *     出报告、定方案、用户给了长期约定）。纯问答跳过。
 *   - 记「做了什么 + 定了什么规矩」；用户问题本身不是记录对象（除非体现偏好）。
 *   - 不记：搜索结果、临时路径、工具报错这类流水垃圾。
 *   - 日志攒够（约 30 天）要蒸馏成笔记，然后删旧日志。
 */

const RECORD_WRITE_DISCIPLINE =
  'Write only after REAL work with cross-session value (building, fixing, a report, a decision, a long-term agreement). Skip pure Q&A turns. Record what you did and what the user decided; do not record the question itself unless it expresses a preference. Never record search results, temp paths, or tool errors.';

export function createRecordLogAppendTool(runtime) {
  return {
    name: 'record_log_append',
    description:
      `Append one line to this workspace log (append-only, never edited). TRIAGE RULE: use the log when something happened that you will want to look up later by time — what you did, what was decided, what broke. Rules that must always be known go to memory; structured knowledge goes to record_note_write. ${RECORD_WRITE_DISCIPLINE} Logs are raw material: distill them into notes (record_note_write) once they pile up (~30 days), then prune the old logs.`,
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'One line: what you did / what was decided (max 2000 chars).' },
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
      return formatRecordLogAppend(runtime.record.appendLog({ workspaceId: workspace, text: args?.text }));
    },
  };
}

export function createRecordLogReadTool(runtime) {
  return {
    name: 'record_log_read',
    description:
      "Read this workspace log: one day when date is given, otherwise the day list plus the most recent day. Days past the retention window are flagged so you know they should be distilled into a note.",
    parameters: {
      type: 'object',
      properties: {
        date: { type: 'string', description: 'YYYY-MM-DD. Omit for the day list + latest day.' },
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
      const log = runtime.record.readLog(workspace, args?.date ?? null);
      return formatRecordLogRead(log, runtime.record.logDays(workspace), Boolean(args?.date));
    },
  };
}

export function createRecordLogSearchTool(runtime) {
  return {
    name: 'record_log_search',
    description: 'Search this workspace log by keyword across days. Returns date + line pairs, newest first.',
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
      return formatRecordLogSearch(args?.query, runtime.record.searchLog({
        workspaceId: workspace,
        query: args?.query,
        limit: args?.limit ?? 20,
      }));
    },
  };
}

export function createRecordNoteWriteTool(runtime) {
  return {
    name: 'record_note_write',
    description:
      'Create or update a note in this workspace: structured knowledge you consult on demand — procedures, architecture, manuals. TRIAGE RULE: distill notes from the logs, do not invent them. A one-line rule belongs in memory; a single event belongs in record_log_append. Updating archives the previous body as a history version. Use [[Title]] inside the body to link other notes.',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Note title (unique per workspace, max 120 chars).' },
        body: { type: 'string', description: 'Markdown body (max 64KB). Use [[Title]] for links.' },
        tags: { type: 'array', items: { type: 'string' }, description: 'Optional tags (max 8).' },
        id: { type: 'string', description: 'Existing note id (or unique prefix) to update.' },
        workspace: { type: 'string', description: 'Absolute workspace directory path. Required.' },
      },
      required: ['title', 'workspace'],
      additionalProperties: false,
    },
    output: OUTPUT_TEXT,
    async execute(args, exec) {
      exec?.signal?.throwIfAborted?.();
      const workspace = String(args?.workspace ?? '').trim();
      if (!workspace) return '未写入：必须传 workspace（工作区绝对路径）。';
      const result = runtime.record.writeNote({
        workspaceId: workspace,
        id: args?.id ?? null,
        title: args?.title,
        body: args?.body ?? '',
        tags: args?.tags ?? null,
      });
      return formatRecordNoteWrite(result);
    },
  };
}

export function createRecordNoteReadTool(runtime) {
  return {
    name: 'record_note_read',
    description:
      'Read one note in full: body, tags, outgoing [[links]] and the archived history versions. Use record_note_write with an id to publish a new version.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Note id, or a unique prefix of it.' },
        workspace: { type: 'string', description: 'Absolute workspace directory path. Required.' },
      },
      required: ['id', 'workspace'],
      additionalProperties: false,
    },
    output: OUTPUT_TEXT,
    async execute(args, exec) {
      exec?.signal?.throwIfAborted?.();
      const workspace = String(args?.workspace ?? '').trim();
      if (!workspace) return '未读取：必须传 workspace（工作区绝对路径）。';
      return formatRecordNoteRead(runtime.record.readNote(workspace, args?.id));
    },
  };
}

export function createRecordNoteSearchTool(runtime) {
  return {
    name: 'record_note_search',
    description:
      'Search this workspace notes by keyword (title / tags / body). Returns ids, titles and snippets; use record_note_read for the full text.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Keyword or phrase.' },
        limit: { type: 'integer', description: 'Max results (1-50, default 10).' },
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
      return formatRecordNoteSearch(args?.query, runtime.record.searchNotes({
        workspaceId: workspace,
        query: args?.query,
        limit: args?.limit ?? 10,
      }));
    },
  };
}

// ------------------------------------------------------------------ 文案

export function formatRecordLogAppend(r) {
  if (!r.ok) return r.code === 'empty_text' ? '未记录：内容为空。' : `未记录（${r.code}）。`;
  return r.deduped ? '今天已有同样的记录，没有重复追加。' : `已记入 ${r.date} 的日志。`;
}

export function formatRecordLogRead(log, days, explicitDate) {
  if (explicitDate) return log.text ? log.text : `${log.date} 没有日志。`;
  if (days.length === 0) return '这个工作区还没有日志。';
  const stale = days.filter((d) => d.stale);
  const lines = [`有日志的日期（共 ${days.length} 天）：${days.map((d) => d.date).join(', ')}`];
  if (stale.length > 0) {
    lines.push(`其中 ${stale.length} 天已超过保留期（${stale.map((d) => d.date).join(', ')}），建议蒸馏成笔记后删掉。`);
  }
  lines.push('');
  lines.push(`— ${log.date ?? '（空）'} —`);
  lines.push(log.text || '（空）');
  return lines.join('\n');
}

export function formatRecordLogSearch(query, r) {
  if (!r.ok) return `检索未执行（${r.code}）。`;
  if (r.items.length === 0) return `日志里没有找到与「${query}」相关的记录。`;
  const lines = [`命中 ${r.items.length} 条：`];
  for (const item of r.items) lines.push(`- ${item.date} ${item.line}`);
  return lines.join('\n');
}

export function formatRecordNoteWrite(r) {
  if (!r.ok) {
    const reason =
      r.code === 'empty_title'
        ? '标题为空'
        : r.code === 'ambiguous'
          ? `这个 id 前缀命中了多篇笔记（${(r.ids ?? []).map((id) => id.slice(0, 8)).join(', ')}），请用更长的 id`
          : r.code === 'title_exists'
            ? `同工作区已有同名笔记（id ${r.id}），改用那个 id 更新`
            : r.code === 'body_too_large'
              ? `正文超过 ${r.limit} 字节，请拆成多篇`
              : r.code === 'not_found'
                ? '要更新的 id 不存在'
                : r.code;
    return `未写入（${reason}）。`;
  }
  return r.code === 'created'
    ? `已创建笔记 [${r.note.id.slice(0, 8)}]「${r.note.title}」（${r.note.bytes} 字节）。`
    : `已更新笔记 [${r.note.id.slice(0, 8)}]「${r.note.title}」，旧正文已存为历史版本（当前第 ${r.note.versions} 版）。`;
}

export function formatRecordNoteRead(r) {
  if (!r.ok) return r.code === 'not_found' ? '没有找到这篇笔记（id 不对或已删除）。' : `读取失败（${r.code}）。`;
  const note = r.note;
  const lines = [`[${note.id.slice(0, 8)}] ${note.title}`];
  if (note.tags?.length) lines.push(`标签：${note.tags.join(', ')}`);
  if (note.links?.length) lines.push(`链接：${note.links.map((t) => `[[${t}]]`).join(' ')}`);
  lines.push(`版本：${note.versions ?? 1} · 更新于 ${new Date(note.updatedAt || 0).toLocaleString()}`);
  if (r.versions?.length) lines.push(`历史版本：${r.versions.slice(0, 5).join(', ')}${r.versions.length > 5 ? ' …' : ''}`);
  lines.push('— 正文 —');
  lines.push(note.body || '（空笔记）');
  return lines.join('\n');
}

export function formatRecordNoteSearch(query, r) {
  if (!r.ok) return `检索未执行（${r.code}）。`;
  if (r.total === 0) return `笔记里没有找到与「${query}」相关的内容。`;
  const where = { title: '标题', tags: '标签', body: '正文' };
  const lines = [`命中 ${r.total} 篇（显示 ${r.items.length} 篇）：`];
  for (const note of r.items) {
    lines.push(`- [${note.id.slice(0, 8)}] ${note.title}${note.versions > 1 ? `（${note.versions} 版）` : ''}`);
    if (note.tags?.length) lines.push(`  标签：${note.tags.join(', ')}`);
    if (note.snippet) lines.push(`  摘要：${note.snippet}`);
    lines.push(`  命中${where[note.matchedIn] ?? '内容'} · 更新于 ${new Date(note.updatedAt || 0).toLocaleString()}`);
  }
  return lines.join('\n');
}
