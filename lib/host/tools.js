/**
 * 模型可调用的两个工具。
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
      'Store a fact directly into THIS workspace memory (no confirmation needed). For scope=shared the call becomes a pending proposal the user must accept; shared memory is never written silently. Use short, single-fact sentences in the user language.',
    parameters: {
      type: 'object',
      properties: {
        text: {
          type: 'string',
          description: 'One sentence stating the fact, in the same language the user speaks.',
        },
        title: {
          type: 'string',
          description: 'Optional short title shown in lists (max 120 chars).',
        },
        tags: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional tags for filtering (max 8, each ≤24 chars).',
        },
        body: {
          type: 'string',
          description:
            'Optional long body with details (max 4000 chars). NOT injected into the prompt; readable later via lifecycle_memory_read.',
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
          title: args?.title ?? '',
          tags: args?.tags ?? null,
          body: args?.body ?? '',
        });
        return `共享记忆需要用户确认。${formatProposalResult(result)}`;
      }

      const workspaceId = String(args?.workspace ?? '').trim();
      if (!workspaceId) {
        return '未写入：scope=workspace 时必须传 workspace（工作区绝对路径）。';
      }
      const result = runtime.memory.addModelEntry({
        scope: 'workspace',
        workspaceId,
        text: args?.text,
        title: args?.title ?? '',
        tags: args?.tags ?? null,
        body: args?.body ?? '',
      });
      return formatRememberResult(result);
    },
  };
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

/** 检索结果文本：命中几条、命中在哪个字段、每条是谁写的。 */
export function formatSearchResult(query, r) {
  if (!r.ok) return `检索未执行（${r.code}）。`;
  if (r.total === 0) return `没有找到与「${query}」相关的记忆。`;
  const fieldName = { title: '标题', text: '一句话', tags: '标签', body: '正文' };
  const lines = [`命中 ${r.total} 条（显示 ${r.items.length} 条）：`];
  for (const item of r.items) {
    const where = item.scope === 'shared' ? '共享' : `工作区 ${item.workspaceId ?? '?'}`;
    const who = item.author === 'model' ? '模型写的' : '你写的';
    const hit = (item.matchedIn ?? []).map((f) => fieldName[f] ?? f).join('/');
    lines.push(`- [${item.id.slice(0, 8)}] ${item.title ? `${item.title}：` : ''}${item.text}`);
    const extra = [];
    if (item.tags?.length) extra.push(`标签 ${item.tags.join(', ')}`);
    if (item.body) extra.push('有正文（用 lifecycle_memory_read 查看）');
    lines.push(
      `  ${where} · ${who} · 命中${hit || '内容'} · 更新于 ${new Date(item.updatedAt || 0).toLocaleString()}` +
        (extra.length > 0 ? ` · ${extra.join(' · ')}` : ''),
    );
  }
  return lines.join('\n');
}

/**
 * 读取一条记忆的完整内容（含正文）。
 *
 * 正文刻意不进 prompt 注入：它可能很长，只在一句话不够用时才按需取。
 */
export function createReadMemoryTool(runtime) {
  return {
    name: 'lifecycle_memory_read',
    description:
      'Read one memory entry in full, including its long body. The body is never injected into the prompt automatically, so use this when the one-line summary is not enough.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Memory id, or a unique prefix of it.' },
      },
      required: ['id'],
      additionalProperties: false,
    },
    output: OUTPUT_TEXT,
    async execute(args, exec) {
      exec?.signal?.throwIfAborted?.();
      const result = runtime.memory.read(args?.id);
      return formatReadResult(result);
    },
  };
}

/** 单条记忆的完整视图。 */
export function formatReadResult(r) {
  if (!r.ok) {
    if (r.code === 'ambiguous') {
      return `这个前缀命中了多条记忆（${r.ids.map((id) => id.slice(0, 8)).join(', ')}），请用更长的 id。`;
    }
    return r.code === 'not_found' ? '没有找到这条记忆（id 不对或已被删除）。' : `读取失败（${r.code}）。`;
  }
  const e = r.entry;
  const lines = [];
  lines.push(`[${e.id.slice(0, 8)}] ${e.title ? `${e.title}：` : ''}${e.text}`);
  if (e.tags?.length) lines.push(`标签：${e.tags.join(', ')}`);
  lines.push(e.scope === 'shared' ? '层级：共享' : `层级：工作区 ${e.workspaceId ?? '?'}`);
  lines.push(`作者：${e.author === 'model' ? '模型' : '用户'} · 更新于 ${new Date(e.updatedAt || 0).toLocaleString()}`);
  if (e.conflict) lines.push('⚠ 与另一条记忆冲突（取值不同），等你裁决。');
  if (r.superseded) lines.push(`⚠ 已被 ${r.superseded.slice(0, 8)} 取代，不是当前版本。`);
  if (e.body) {
    lines.push('— 正文 —');
    lines.push(e.body);
  } else {
    lines.push('（没有正文）');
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
      'Queue a fact for the user to confirm before it enters long-term memory. Nothing is stored until the user accepts it in the Memory panel. Use scope=shared only for facts that hold in every workspace; use scope=workspace plus the absolute workspace path for anything tied to one project, port, path, or file.',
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
