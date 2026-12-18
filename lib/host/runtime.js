/**
 * 宿主运行时：把核心模块拼成插件能直接用的能力。
 *
 * 刻意不 import 任何 `@deepseek-ai/*`：第三方组合包在 profile 里解析不到宿主包
 * （`dsh-session-manager` 也只依赖 node 内建 + cordis 的 peer），
 * 所以访问宿主一律通过注入的 ctx 与 config。
 *
 * 0.29.0 起只负责记忆 / 个性化 / 面板数据；本地模型探测与清理整条线已移除（D55）。
 */
import path from 'node:path';

import { TypedMemoryStore, PROMPT_BUDGET } from '../core/memory-store.js';
import { WorkspaceMemoryStore } from '../core/workspace-memory.js';
import { EmbeddingService } from '../core/embeddings.js';
import { ProfileStore } from './profile-store.js';
import { ProposalStore } from './proposal-store.js';

/**
 * 记忆段的固定使用说明。
 *
 * 只注入条目本身时，模型看到的是一堆“事实”，不知道这是可写、可检索的记忆系统，
 * 于是既不会在得到长期约束时主动写，也不会在注入区没看到时去搜（D54）。
 * 这段说明必须**始终注入**（哪怕一条记忆都没有），否则“该写”的时机永远不会被想起。
 */
export const MEMORY_GUIDANCE = [
  '这里是你跨会话保留的记忆，可能不完整或已过期；与用户当前说法冲突时以用户为准。',
  '- 写入：用户明确要求记住、给出长期偏好或硬规则，或你踩坑发现了环境约束、关键命令、易错点——凡是不记下下次就可能做错或重复踩坑的结论，用 lifecycle_memory_remember 立即写入（不限字数，只写结论，不写流水账）。',
  '- 归属：只对当前项目有意义的填 scope=workspace，直接生效；跨项目通用的规则填 scope=shared，会先进入待确认，用户接受后才生效。',
  '- 检索：注入区装不下的条目、更早的记忆，或你记得记过却在这里没看到时，用 lifecycle_memory_search 搜索（默认同时查共享层和本工作区）。',
  '- 整理：条目过时、写错、太长挤预算，或两条该合并时，用 lifecycle_memory_edit 按 id 改写（旧版本留档，自动成为新版本）；确定没用的用 lifecycle_memory_forget 忘掉（留审计痕迹，不物理删除）。工作区层直接生效，共享层仍需用户确认。',
].join('\n');

/** 被预算挤掉的条目不能静默消失：告诉模型还有几条，并指明去哪找。 */
function droppedNote(count) {
  return count > 0 ? `\n（另有 ${count} 条超出预算未注入，可用 lifecycle_memory_search 按关键词检索）` : '';
}

export class HostRuntime {
  /**
   * @param {object} options
   * @param {string} options.rootDir   插件数据目录（memory/ 等都在这里）
   * @param {string|null} [options.workspaceId]
   * @param {object} [options.config]
   */
  constructor({ rootDir, workspaceId = null, config = {} } = {}) {
    if (!rootDir) throw new Error('HostRuntime: rootDir required');
    this.rootDir = rootDir;
    this.workspaceId = workspaceId || null;
    this.config = config ?? {};
    this.diagnostics = [];
    /**
     * 每个工作区“最近一条用户消息”，只用于注入时按相关度排序。
     * 注入发生在 systemPrompt 组装期，那里拿不到当前请求的消息，
     * 所以由 `session/event` 的 `user/message` 提前记下来。
     * @type {Map<string, {text:string, at:number}>}
     */
    this.promptHints = new Map();
    /** 上一次真实注入的统计，面板用来显示“丢弃了 N 条”。 */
    this.injection = null;
    this.memory = new TypedMemoryStore({ rootDir });
    this.docs = new WorkspaceMemoryStore({ rootDir });
    /** 向量检索（可选增强，D57）：没配 config.embedding 就是 null 能力，全部退回字面打分。 */
    this.embeddings = new EmbeddingService({ rootDir, config: this.config.embedding ?? null, fetchImpl: this.config.fetchImpl ?? null });
    /** 用户自有的助手设定（只有 UI 能写，模型没有写入口）。 */
    this.profiles = new ProfileStore({ rootDir });
    /** 模型的记忆提议暂存（等待用户在面板里接受/拒绝）。 */
    this.proposals = new ProposalStore({ rootDir, now: () => Date.now() });
    /**
     * 注入预算（字节）。默认守 D11 的 1KB / 2KB；
     * 配成 0 = 不截断（Infinity；有向量 / 动态编辑后由模型自己整理，D57）。
     */
    const budget = config.promptBudget && typeof config.promptBudget === 'object' ? config.promptBudget : {};
    const unbudgeted = config.promptBytes === 0 || budget.unlimited === true;
    const pick = (value, fallback) =>
      unbudgeted ? Infinity : (Number.isFinite(value) ? value : fallback);
    this.promptBudget = {
      sharedBytes: pick(budget.sharedBytes, PROMPT_BUDGET.sharedBytes),
      workspaceBytes: pick(budget.workspaceBytes, PROMPT_BUDGET.workspaceBytes),
    };
  }

  /**
   * 会话目录解析器：由 index.js 注入。
   *
   * 工具执行时 `exec` 只带 `agent.id`；真正可靠的会话目录是
   * `agent.session.header.cwd`（注入用的也是它）。
   * `exec.parent.host.cwd` 在桌面宿主上实测为空，不能依赖。
   */
  setCwdResolver(fn) {
    this.cwdResolver = typeof fn === 'function' ? fn : null;
  }

  /**
   * 解析某个 agent 的会话目录；拿不到就返回 null（绝不猜）。
   * @param {string} agentId
   * @returns {string|null}
   */
  cwdForAgent(agentId) {
    if (!agentId || !this.cwdResolver) return null;
    try {
      const cwd = this.cwdResolver(String(agentId));
      return typeof cwd === 'string' && cwd.trim() !== '' ? cwd.trim() : null;
    } catch (err) {
      this.diagnostics.push('cwdForAgent: ' + String(err?.message ?? err));
      return null;
    }
  }

  /**
   * 记下某个工作区最近一条用户消息（注入按它做相关度排序）。
   * 太旧的消息没有参考价值，所以带 TTL。
   * @param {string} workspaceId 工作区路径
   * @param {string} text        用户消息文本
   */
  rememberHint(workspaceId, text) {
    if (!workspaceId || typeof text !== 'string') return;
    const trimmed = text.trim();
    if (trimmed === '') return;
    // 太长的话取尾部：用户提问的重点一般在后半句。
    const clipped = trimmed.length > 600 ? trimmed.slice(-600) : trimmed;
    const hit = { text: clipped, at: Date.now(), vector: null };
    this.promptHints.set(String(workspaceId), hit);
    // 有 embedding 源就把当前问题的向量也备好（异步，失败静默：排序退回字面）。
    if (this.embeddings.enabled) {
      void this.embeddings.embedQuery(clipped).then((v) => {
        if (v) hit.vector = v;
      });
    }
  }

  /** 取该工作区最近的用户消息；超过 30 分钟就不再当作“当前问题”。 */
  hintFor(workspaceId) {
    if (!workspaceId) return null;
    const hit = this.promptHints.get(String(workspaceId));
    if (!hit) return null;
    if (Date.now() - hit.at > 30 * 60 * 1000) return null;
    return hit.text;
  }

  /** 当前问题的向量（没配 embedding / 还没算出来 → null）。 */
  hintVectorFor(workspaceId) {
    if (!workspaceId) return null;
    const hit = this.promptHints.get(String(workspaceId));
    return hit?.vector ?? null;
  }

  /**
   * 检索（异步，带可选的向量增强，D57）。
   * 若配了 embedding：先把相关池子的向量补齐，再拿当前问题的向量一起打分。
   * 任何一步失败都静默退回字面打分（memory.search 内部同样只做字面）。
   */
  async searchMemory({ query, scope = null, workspaceId = null, limit = 20 } = {}) {
    let queryVector = null;
    let vectorOf = null;
    if (this.embeddings.enabled) {
      try {
        const pool = this.memory.pool({ scope, workspaceId });
        await this.embeddings.ensureVectors(pool.map((e) => e.text));
        queryVector = await this.embeddings.embedQuery(query);
        if (queryVector) vectorOf = (text) => this.embeddings.getVector(text);
      } catch (err) {
        this.diagnostics.push(`embedding: ${err?.message ?? err}`);
      }
    }
    return this.memory.search({ query, scope, workspaceId, limit, queryVector, vectorOf });
  }

  /** 把某工作区所有条目的向量预热一遍（写记忆后调，注入时才能用上语义排序）。 */
  async warmVectors(workspaceId = null) {
    if (!this.embeddings.enabled) return { ok: false, code: 'embedding_disabled' };
    try {
      const texts = this.memory.pool({ workspaceId: workspaceId ?? this.workspaceId }).map((e) => e.text);
      const ok = await this.embeddings.ensureVectors(texts);
      this.embeddings.prune(this.memory.list({ includeSuperseded: true }).map((e) => e.text));
      return { ok, error: ok ? null : this.embeddings.lastError };
    } catch (err) {
      this.diagnostics.push(`embedding warm: ${err?.message ?? err}`);
      return { ok: false, error: String(err?.message ?? err) };
    }
  }

  /** 面板用的向量状态。 */
  embeddingStatus() {
    return {
      enabled: this.embeddings.enabled,
      kind: this.embeddings.kind,
      model: this.embeddings.model,
      cached: this.embeddings.cachedCount,
      lastError: this.embeddings.lastError ?? null,
    };
  }

  /**
   * 注入到 system prompt 的记忆文本（已按预算截断）。
   *
   * **只渲染共享层**。工作区记忆按会话的 cwd 走 `workspaceMemoryText()`，
   * 否则所有项目的条目会串到同一次对话里（桌面进程的 workspaceId 是 profile 目录，
   * 分不开工作区）。
   */
  memoryText() {
    try {
      const rendered = this.memory.render({
        workspaceId: null,
        maxSharedBytes: this.promptBudget.sharedBytes,
      });
      // 共享层没有工作区上下文，拿不到“当前问题”，所以不按相关度排序；
      // 这里只记录统计，供面板显示“丢弃了多少条”。
      this.#noteInjection('shared', rendered, false);
      // 使用说明始终在：没有条目时也要让模型知道记忆工具存在（D54）。
      const parts = ['## 记忆', MEMORY_GUIDANCE];
      if (rendered.text) parts.push(rendered.text + droppedNote(rendered.dropped.shared));
      return parts.join('\n\n');
    } catch (err) {
      this.diagnostics.push(`memory.render: ${err?.message ?? err}`);
      return '';
    }
  }

  /** 某一个工作区的条目记忆（给按 agent 注册的 scoped section 用）。 */
  workspaceMemoryText(workspaceId) {
    if (!workspaceId) return '';
    try {
      // 用该工作区最近一条用户消息做相关度排序：预算有限时先注入“现在要用的”。
      const hint = this.hintFor(workspaceId);
      const rendered = this.memory.render({
        workspaceId,
        maxSharedBytes: 0,
        query: hint,
        queryVector: this.hintVectorFor(workspaceId),
        maxWorkspaceBytes: this.promptBudget.workspaceBytes,
        vectorOf: this.embeddings.enabled ? (text) => this.embeddings.getVector(text) : null,
      });
      this.#noteInjection('workspace', rendered, Boolean(hint));
      return rendered.text
        ? rendered.text + droppedNote(rendered.dropped.workspace)
        : '';
    } catch (err) {
      this.diagnostics.push(`workspaceMemory.render: ${err?.message ?? err}`);
      return '';
    }
  }

  /**
   * 记录上一次注入的统计（面板显示“丢弃 N 条”用）。
   * 共享层与工作区层是两次独立渲染，所以合并成一条记录。
   */
  #noteInjection(layer, rendered, ranked) {
    const now = Date.now();
    const prev = this.injection;
    const fresh = prev && now - prev.at < 5000 ? prev : { at: now, shared: null, workspace: null };
    fresh.at = now;
    fresh[layer] = {
      injected: layer === 'shared' ? rendered.counts.shared - rendered.dropped.shared : rendered.counts.workspace - rendered.dropped.workspace,
      total: layer === 'shared' ? rendered.counts.shared : rendered.counts.workspace,
      dropped: layer === 'shared' ? rendered.dropped.shared : rendered.dropped.workspace,
      ranked,
    };
    this.injection = fresh;
  }

  /** 注入到 system prompt 的用户设定；空设定返回空串。 */
  profileText() {
    try {
      return this.profiles.promptText();
    } catch (err) {
      this.diagnostics.push(`profile.render: ${err?.message ?? err}`);
      return '';
    }
  }

  /**
   * 记忆面板的数据：共享层 + 每个工作区一组（可折叠）+ 待用户确认的模型提议。
   *
   * 工作区列表来自宿主 `workspaceRegistry`（传进来的 `workspaces`），再并上
   * `typed.json` 里已经出现过的工作区——新建的项目目录只要被宿主登记过，
   * 面板里就会自动多出一组，不需要用户手动“创建记忆”.
   *
   * @param {{workspaces?: Array<{id?:string, path?:string, title?:string}>}} [options]
   */
  memoryPanel({ workspaces = [] } = {}) {
    const toRow = (entry) => ({
      id: entry.id,
      text: entry.text,
      scope: entry.scope,
      workspaceId: entry.workspaceId ?? null,
      author: entry.author ?? entry.source ?? 'model',
      updatedAt: entry.updatedAt ?? 0,
      conflict: entry.conflict === true,
    });

    const pending = this.proposals.list().map((item) => ({
      id: item.id,
      text: item.text,
      scope: item.scope,
      workspaceId: item.workspaceId ?? null,
      reason: item.reason ?? '',
      createdAt: item.createdAt ?? 0,
    }));

    /** 工作区 id -> 显示信息。key 用工作区**路径**，和记忆条目的 workspaceId 同一口径。 */
    const groups = new Map();
    const ensure = (id, extra = {}) => {
      const key = String(id ?? '').trim();
      if (!key) return null;
      let group = groups.get(key);
      if (!group) {
        group = { id: key, title: extra.title ?? '', label: extra.label ?? path.basename(key), entries: [], pending: [] };
        groups.set(key, group);
      } else if (extra.title && !group.title) {
        group.title = extra.title;
      }
      return group;
    };

    for (const workspace of workspaces) {
      const id = workspace?.path ?? workspace?.id;
      if (!id) continue;
      ensure(String(id), { title: workspace.title ?? '', label: path.basename(String(id)) });
    }

    const workspaceEntries = this.memory.list({ scope: 'workspace' }).map(toRow);
    for (const entry of workspaceEntries) {
      ensure(entry.workspaceId);
      groups.get(String(entry.workspaceId))?.entries.push(entry);
    }
    for (const item of pending) {
      if (item.scope !== 'workspace' || !item.workspaceId) continue;
      ensure(item.workspaceId);
      groups.get(String(item.workspaceId))?.pending.push(item);
    }

    const workspaceGroups = [...groups.values()]
      .map((group) => ({
        id: group.id,
        label: group.label,
        title: group.title,
        entries: group.entries,
        pending: group.pending,
        doc: this.docs.read(group.id),
        docBytes: this.docs.sizeOf(group.id),
      }))
      .sort((a, b) => (a.label || '').localeCompare(b.label || ''));

    // 显示名：宿主登记过 title 就用 title，否则用路径最后一段。
    // 同名时补上父目录名（`default-workspace (deepseek-harness)`），
    // 否则不同盘下同名目录在面板里长得一模一样。区分只按路径分段做，
    // 不用 path.basename —— 它只认当前平台的分隔符，测试里会翻车。
    const segmentsOf = (value) => String(value ?? '').split(/[\\/]+/).filter(Boolean);
    const baseLabelOf = (group) => {
      const title = String(group.title ?? '').trim();
      if (title) return title;
      const segments = segmentsOf(group.id);
      return segments[segments.length - 1] ?? group.id;
    };
    const labelCounts = new Map();
    for (const group of workspaceGroups) {
      const base = baseLabelOf(group);
      labelCounts.set(base, (labelCounts.get(base) ?? 0) + 1);
    }
    for (const group of workspaceGroups) {
      const base = baseLabelOf(group);
      if ((labelCounts.get(base) ?? 0) > 1) {
        const segments = segmentsOf(group.id);
        const parent = segments.length >= 2 ? segments[segments.length - 2] : '';
        group.label = parent ? `${base} (${parent})` : base;
      } else {
        group.label = base;
      }
    }
    // 补完父目录后缀后按最终显示名重排，顺序才和界面上看到的一致。
    workspaceGroups.sort(
      (a, b) => String(a.label).localeCompare(String(b.label)) || String(a.id).localeCompare(String(b.id)),
    );

    return {
      workspaceId: this.workspaceId,
      shared: {
        entries: this.memory.list({ scope: 'shared' }).map(toRow),
        pending: pending.filter((item) => item.scope === 'shared'),
      },
      workspaces: workspaceGroups,
      pendingCount: pending.length,
      budget: { ...this.promptBudget },
      // 上一次真实注入的情况：被预算挤掉几条，用户该不该担心“记了但没生效”。
      injection: this.injection,
      // 向量检索状态（D57）：没配 embedding 就 enabled:false。
      embedding: this.embeddingStatus(),
    };
  }
}
