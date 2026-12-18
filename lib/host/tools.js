/**
 * 模型可调用的工具：记忆（提议 / 直写 / 检索）。
 *
 * 本地模型清理工具已随 D55 移除（由更完整的本地模型插件负责）。
 *
 * 直接用普通对象定义：`ctx.tools.register()` 只校验 `output.schema` 与 `render`，
 * 不要求经过 `defineTool()`，因此无需从宿主包 import 任何东西。
 */

const OUTPUT_TEXT = {
  schema: { type: 'string' },
  render: (_args, value) => [{ type: 'text', text: String(value) }],
};

/**
 * 当前会话的真实工作目录。
 *
 * 宿主在 `ToolExecutionInput.parent.host.cwd` 里给出这个值。
 * **它比模型手填的 workspace 参数可靠得多**——参数会被上下文里别的项目带偏
 * （真实事故：在 D:\APK 会话里，模型把 workspace 填成了
 * D:\UnityProjects\liminal-01，记忆写进了错误的工作区，永远不会被注入）。
 */
function sessionCwd(runtime, exec) {
  // 首选宿主给的 host.cwd（部分宿主会填）；桌面宿主实测为空。
  const fromHost = exec?.parent?.host?.cwd;
  if (typeof fromHost === 'string' && fromHost.trim() !== '') return fromHost.trim();
  // 兜底：用 agent.id 反查会话 cwd（与注入同一条路径，验证过可用）。
  const agentId = exec?.agent?.id;
  return runtime?.cwdForAgent?.(agentId) ?? null;
}

/**
 * 决定这次操作作用于哪个工作区：**会话目录优先**，拿不到才退回参数。
 *
 * 两者都有但不同时，用会话目录，并把被忽略的值带回去告诉调用方——
 * 静默纠正会让人以为写到了别处。
 */
function resolveWorkspace(runtime, args, exec) {
  const fromSession = sessionCwd(runtime, exec);
  const fromArg = String(args?.workspace ?? '').trim() || null;
  if (fromSession) {
    return {
      workspaceId: fromSession,
      source: 'session',
      ignored: fromArg && fromArg !== fromSession ? fromArg : null,
    };
  }
  if (fromArg) return { workspaceId: fromArg, source: 'argument', ignored: null };
  return { workspaceId: null, source: 'none', ignored: null };
}

/** 参数里那个被会话目录覆盖掉的 workspace 的说明（没有就不返回空串）。 */
function ignoredWorkspaceNote(resolved) {
  return resolved.ignored
    ? `\n（已忽略参数里的 workspace "${resolved.ignored}"：本次使用当前会话目录 "${resolved.workspaceId}"。）`
    : '';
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
      'Store a fact or key point into memory (no length limit). Write here only when not knowing this would make you do the wrong thing next session — constraints, environment facts, hard rules, long-term preferences. For scope=shared the call becomes a pending proposal the user must accept; shared memory is never written silently.',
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
          description:
            'Only needed when the host gives no session directory. Normally omit it: the current session working directory is used automatically.',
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

      const resolved = resolveWorkspace(runtime, args, exec);
      if (!resolved.workspaceId) {
        return '未写入：拿不到当前会话的工作目录，也没有传 workspace。';
      }
      const result = runtime.memory.addModelEntry({ scope: 'workspace', workspaceId: resolved.workspaceId, text: args?.text });
      if (result.ok && runtime.embeddings?.enabled) void runtime.warmVectors(resolved.workspaceId);
      return formatRememberResult(result) + ignoredWorkspaceNote(resolved);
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
 * 字面：字符二元组覆盖度 + 精确子串兜底（永远可用）。
 * 语义：配了 embedding 源时额外用向量相似度（D57，可选增强）。
 * 返回里带 id，方便后续在面板里定位，或用 lifecycle_memory_edit / forget。
 */
export function createSearchMemoryTool(runtime) {
  return {
    name: 'lifecycle_memory_search',
    description:
      'Search stored memory entries by keyword. Uses substring + character-bigram scoring, plus embedding similarity when an embedding source is configured. Returns matching entries with their ids, scope, and update time.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Keyword or phrase to look for.' },
        scope: {
          type: 'string',
          enum: ['shared', 'workspace'],
          description: 'Optional: restrict to one layer. Omit to search the shared layer plus the current workspace.',
        },
        workspace: {
          type: 'string',
          description:
            'Optional. Omit to use the current session working directory (the default search covers it and the shared layer; other workspaces are never included unless named here).',
        },
        limit: { type: 'integer', description: 'Max results (1-100, default 20).' },
      },
      required: ['query'],
      additionalProperties: false,
    },
    output: OUTPUT_TEXT,
    async execute(args, exec) {
      exec?.signal?.throwIfAborted?.();
      const scope = args?.scope ?? null;
      // 只检索工作区层时才需要 workspace；显式给了参数就用参数，否则用会话目录。
      const resolved =
        scope === 'workspace' || !scope ? resolveWorkspace(runtime, args, exec) : { workspaceId: null };
      const result = await runtime.searchMemory({
        query: args?.query,
        scope,
        workspaceId: resolved.workspaceId,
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
    lines.push(`  ${where} · ${who} · 更新于 ${new Date(item.updatedAt || 0).toLocaleString()}${item.match === 'semantic' ? ' · 语义命中' : ''}`);
  }
  return lines.join('\n');
}

/**
 * 在一个工作区能看到的池子里按 id 前缀找条目：先本工作区，再共享层。
 * （共享层与工作区条目互不同层，先匹配到的以工作区优先。）
 */
function findVisibleEntry(runtime, id, workspaceId) {
  const ws = workspaceId ? runtime.memory.resolveId(id, { scope: 'workspace', workspaceId }) : { ok: false, code: 'not_found' };
  if (ws.ok) return { ...ws, layer: 'workspace' };
  const shared = runtime.memory.resolveId(id, { scope: 'shared' });
  if (shared.ok) return { ...shared, layer: 'shared' };
  // 返回最有信息量的那个错误：ambiguous 优先，其次 not_found。
  if (ws.code === 'ambiguous' || shared.code === 'ambiguous') return { ok: false, code: 'ambiguous' };
  return { ok: false, code: shared.code || ws.code || 'not_found' };
}

export function formatEditResult(r) {
  if (!r.ok) {
    if (r.code === 'not_found') return '未修改：找不到这条记忆（可能已被删或被取代）。可以用 lifecycle_memory_search 找回它的 id。';
    if (r.code === 'ambiguous') return '未修改：这个 id 前缀不唯一，请用更长的 id 前缀。';
    if (r.code === 'empty_text') return '未修改：新内容为空。';
    return `未修改（${r.code}）。`;
  }
  if (r.code === 'proposed') return '已排队，等用户在「记忆」面板里确认后才会改（共享层要用户点头）。';
  if (r.code === 'unchanged') return '内容和原来一样，没有改动。';
  return `已改写（新版本 [${String(r.id).slice(0, 8)}]，旧版本 [${String(r.supersedes).slice(0, 8)}] 留档）。`;
}

export function formatForgetResult(r) {
  if (!r.ok) {
    if (r.code === 'not_found') return '未忘记：找不到这条记忆（可能已被删或被取代）。可以用 lifecycle_memory_search 再找。';
    if (r.code === 'ambiguous') return '未忘记：这个 id 前缀不唯一，请用更长的 id 前缀。';
    return `未忘记（${r.code}）。`;
  }
  if (r.code === 'proposed') return '已排队，等用户在「记忆」面板里确认后才会忘掉（共享层要用户点头）。';
  return `已忘掉 [${String(r.id).slice(0, 8)}]（只打标记，不再参与注入和检索，数据留档）。`;
}

/**
 * 模型改写一条记忆（D57）：按 id 指到条目，`text` 给新内容。
 * 工作区层直接生效（作者记 model，走 supersedes 链）；共享层转待确认提议。
 */
export function createEditMemoryTool(runtime) {
  return {
    name: 'lifecycle_memory_edit',
    description:
      'Rewrite an existing memory entry by id (shown as [xxxxxxxx] in the injected memory or search results). The old text is kept as a superseded version. Workspace entries apply immediately; shared entries become a pending proposal the user must accept. Use when an entry is outdated, wrong, too long, or two entries should be merged.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'The entry id shown in brackets, e.g. 83ee25fc. An 8-char prefix is enough.' },
        text: { type: 'string', description: 'The new text of the memory (same language as the user speaks).' },
        scope: {
          type: 'string',
          enum: ['workspace', 'shared'],
          description: 'Optional hint: restrict the lookup to one layer. Usually omit — the current workspace and the shared layer are searched.',
        },
        reason: { type: 'string', description: 'Why this edit is needed (shown to the user for shared proposals).' },
      },
      required: ['id', 'text'],
      additionalProperties: false,
    },
    output: OUTPUT_TEXT,
    async execute(args, exec) {
      exec?.signal?.throwIfAborted?.();
      const resolved = resolveWorkspace(runtime, args, exec);
      const found = findVisibleEntry(runtime, args?.id, resolved.workspaceId);
      if (!found.ok) return formatEditResult({ ok: false, code: found.code });

      if (found.layer === 'shared') {
        const queued = runtime.proposals.add({
          text: args?.text,
          scope: 'shared',
          kind: 'edit',
          targetId: found.entry.id,
          reason: args?.reason ?? '',
        });
        if (!queued.ok) return `未修改（${queued.code}）。`;
        return formatEditResult({ ok: true, code: 'proposed' });
      }

      const r = runtime.memory.editEntry(found.entry.id, { text: args?.text, author: 'model' });
      if (r.ok && runtime.embeddings?.enabled) void runtime.warmVectors(found.entry.workspaceId ?? null);
      return formatEditResult(r);
    },
  };
}

/**
 * 模型忘掉一条记忆（D57）：按 id 指到条目，打 forgotten 标记（不物理删）。
 * 工作区层直接生效；共享层转待确认提议。
 */
export function createForgetMemoryTool(runtime) {
  return {
    name: 'lifecycle_memory_forget',
    description:
      'Forget one existing memory entry by id (shown as [xxxxxxxx]). It is marked, not physically deleted: it stops being injected and searched, but stays in the data for audit. Workspace entries apply immediately; shared entries become a pending proposal the user must accept. Use for entries proven wrong or useless.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'The entry id shown in brackets, e.g. 83ee25fc. An 8-char prefix is enough.' },
        scope: {
          type: 'string',
          enum: ['workspace', 'shared'],
          description: 'Optional hint: restrict the lookup to one layer. Usually omit.',
        },
        reason: { type: 'string', description: 'Why it should be forgotten (shown to the user for shared proposals).' },
      },
      required: ['id'],
      additionalProperties: false,
    },
    output: OUTPUT_TEXT,
    async execute(args, exec) {
      exec?.signal?.throwIfAborted?.();
      const resolved = resolveWorkspace(runtime, args, exec);
      const found = findVisibleEntry(runtime, args?.id, resolved.workspaceId);
      if (!found.ok) return formatForgetResult({ ok: false, code: found.code });

      if (found.layer === 'shared') {
        const queued = runtime.proposals.add({
          text: found.entry.text,
          scope: 'shared',
          kind: 'forget',
          targetId: found.entry.id,
          reason: args?.reason ?? '',
        });
        if (!queued.ok) return `未忘记（${queued.code}）。`;
        return formatForgetResult({ ok: true, code: 'proposed' });
      }

      const r = runtime.memory.forgetEntry(found.entry.id, { author: 'model' });
      return formatForgetResult(r);
    },
  };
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
      'Queue a fact for the user to confirm before it enters long-term memory. Nothing is stored until the user accepts it in the Memory panel. No length limit. Use scope=shared only for facts that hold in every workspace; use scope=workspace for anything tied to one project — the current session directory is used automatically.',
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
          description:
            'Only needed when the host gives no session directory. Normally omit it: the current session working directory is used automatically.',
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
      const scope = args?.scope;
      const resolved =
        scope === 'workspace' ? resolveWorkspace(runtime, args, exec) : { workspaceId: null, ignored: null };
      const result = runtime.proposals.add({
        text: args?.text,
        scope,
        workspaceId: resolved.workspaceId,
        reason: args?.reason ?? '',
      });
      return formatProposalResult(result) + ignoredWorkspaceNote(resolved);
    },
  };
}
