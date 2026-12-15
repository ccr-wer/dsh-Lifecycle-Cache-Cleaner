/**
 * 模型可调用的工具：状态、清理、记忆（提议/直写/检索）。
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
      const result = runtime.memory.search({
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
