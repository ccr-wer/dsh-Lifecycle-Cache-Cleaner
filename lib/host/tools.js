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
      'Store a fact or key point into memory (no length limit). Write here only when not knowing this would make you do the wrong thing next session — constraints, environment facts, hard rules, long-term preferences. Project notes that you only consult on demand go in note_write instead. For scope=shared the call becomes a pending proposal the user must accept; shared memory is never written silently.',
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
 * 工作区笔记（只有这一个东西，取代原来的日志/笔记/版本/互链那套）：
 *
 *   note_read —— 读当前工作区笔记全文
 *   note_write —— 写（默认追加一节，mode=replace 时整体覆盖）
 *
 * 正文永不注入 prompt，靠 note_read 按需取。每工作区一个 Markdown 文件。
 */

export function createNoteReadTool(runtime) {
  return {
    name: 'note_read',
    description:
      'Read this workspace note in full. The note is NOT injected into the prompt, so call this when you need project-specific context, decisions, or accumulated know-how.',
    parameters: {
      type: 'object',
      properties: {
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
      const result = runtime.notes.read(workspace);
      return result.text || '这个工作区还没有笔记。';
    },
  };
}

export function createNoteWriteTool(runtime) {
  return {
    name: 'note_write',
    description:
      'Append a section to this workspace note (default), or replace the whole note with mode=replace. Use it for project-specific context, decisions or know-how you want to find later. Not injected into the prompt — read it back with note_read. Max 64KB.',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Text to write (max 64KB).' },
        workspace: { type: 'string', description: 'Absolute workspace directory path. Required.' },
        mode: {
          type: 'string',
          enum: ['append', 'replace'],
          description: 'append (default) adds a timestamped section; replace overwrites the whole note.',
        },
      },
      required: ['text', 'workspace'],
      additionalProperties: false,
    },
    output: OUTPUT_TEXT,
    async execute(args, exec) {
      exec?.signal?.throwIfAborted?.();
      const workspace = String(args?.workspace ?? '').trim();
      if (!workspace) return '未写入：必须传 workspace（工作区绝对路径）。';
      const result = runtime.notes.write(workspace, args?.text, { mode: args?.mode ?? 'append' });
      if (!result.ok) {
        return result.code === 'empty_text'
          ? '未写入：内容为空。'
          : result.code === 'too_large'
            ? `未写入：笔记超过 ${result.limit} 字节上限，请精简。`
            : `未写入（${result.code}）。`;
      }
      return result.code === 'replace' ? `已覆盖笔记（${result.bytes} 字节）。` : `已追加到笔记（${result.bytes} 字节）。`;
    },
  };
}
