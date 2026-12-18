/**
 * 条目化记忆：模型提议 → 程序裁决归属 → 写入前消重 → 满阈值自动升级到共享层。
 *
 * 为什么要程序裁决：共享层一旦被单个工作区的临时约定污染，所有工作区都会读到错的东西。
 * 所以模型只给 `scope` 建议，最终归属由这里按可判定信号算出来；不一致时记审计。
 *
 * 三条纪律：
 *  - 写入必须 confirmed:true（模型只能提议，不能直写）。
 *  - 永不删除条目：更新用 supersedes 链，冲突两条都留并标 conflict。
 *  - 读取有硬预算：记忆进 systemPrompt 会和溢出闸门形成正反馈，必须限长。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

import { writeFileAtomic } from './atomic.js';
import { cosineSimilarity, EMBEDDING_MIN_COSINE } from './embeddings.js';

export const MEMORY_SCOPE = Object.freeze({
  WORKSPACE: 'workspace',
  SHARED: 'shared',
});

/** 相似度达到这个值视为"同一条记忆的新版本"，走 supersede 而不是新增。 */
export const SIMILARITY_THRESHOLD = 0.9;

/** 同一事实在这么多个不同工作区被独立确认后，自动升级到共享层。 */
export const PROMOTE_AFTER_WORKSPACES = 2;

export const PROMPT_BUDGET = Object.freeze({
  sharedBytes: 1024,
  workspaceBytes: 2048,
});

/**
 * 本地绑定信号：只要命中就强制归工作区，无视模型建议。
 * 这些信息离开当前机器/仓库就没有意义，放共享层只会误导别的项目。
 */
const LOCAL_BINDING_PATTERNS = [
  /(?:^|[\s("'`])[A-Za-z]:\\/, // C:\...
  /(?:^|[\s("'`])\/(?:usr|home|opt|var|etc|tmp|mnt|Users)\//, // POSIX 绝对路径
  /\b(?:localhost|127\.0\.0\.1|0\.0\.0\.0)(?::\d+)?\b/i,
  /\bport\s*\d{2,5}\b/i,
  /端口\s*\d{2,5}/,
  /\b[\w-]+\.(?:md|json|js|mjs|cjs|ts|py|sh|ps1|exe|toml|ya?ml)\b/i,
];

export function hasLocalBinding(text) {
  const s = String(text ?? '');
  return LOCAL_BINDING_PATTERNS.some((re) => re.test(s));
}

/**
 * 归属裁决。返回 { scope, reason }。
 *
 * 顺序很重要：先看客观信号（本地绑定），再看模型建议，最后保守落工作区。
 */
export function classifyScope({ text, suggested = 'unsure' } = {}) {
  if (hasLocalBinding(text)) {
    return { scope: MEMORY_SCOPE.WORKSPACE, reason: 'local_binding' };
  }
  if (suggested === MEMORY_SCOPE.SHARED) {
    return { scope: MEMORY_SCOPE.SHARED, reason: 'suggested_shared' };
  }
  return { scope: MEMORY_SCOPE.WORKSPACE, reason: 'default_workspace' };
}

/** 比较用的归一：小写、折叠空白、去标点。存储保留原文。 */
export function normalizeMemoryText(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/[\s\u3000]+/g, ' ')
    .replace(/[，。、；：！？""''（）【】《》,.;:!?()[\]{}"'`]/g, '')
    .trim();
}

export function memoryId(text) {
  return crypto.createHash('sha256').update(normalizeMemoryText(text)).digest('hex').slice(0, 16);
}

/**
 * 带归属的条目 id：`scope + workspaceId + 文本`。
 *
 * 只用文本哈希会让**不同工作区里的同一句话拿到同一个 id**，
 * 于是 `read(id)` 会读到别的工作区那条。带上归属就唯一了。
 */
export function scopedMemoryId({ scope, workspaceId = null, text }) {
  const base = `${scope}\u0000${scope === 'workspace' ? (workspaceId ?? '') : ''}\u0000${normalizeMemoryText(text)}`;
  return crypto.createHash('sha256').update(base).digest('hex').slice(0, 16);
}


function bigrams(s) {
  const out = new Set();
  if (!s) return out;
  if (s.length < 2) {
    out.add(s);
    return out;
  }
  for (let i = 0; i < s.length - 1; i += 1) out.add(s.slice(i, i + 2));
  return out;
}

/** 字符二元组 Jaccard：中文和英文都能用，不依赖分词。 */
export function similarity(a, b) {
  const A = bigrams(normalizeMemoryText(a));
  const B = bigrams(normalizeMemoryText(b));
  if (A.size === 0 || B.size === 0) return 0;
  let inter = 0;
  for (const x of A) if (B.has(x)) inter += 1;
  return inter / (A.size + B.size - inter);
}

const numbersOf = (s) => new Set(String(s ?? '').match(/\d+(?:\.\d+)?/g) || []);

/**
 * 一条记忆被 query 覆盖的比例（0~1）：`|条目 ∩ query| / |条目|`。
 *
 * 为什么不用 Jaccard：Jaccard 会被 query 的长度稀释——用户消息动辄几十字，
 * 命中一条短记忆也会得到很低的分数，排序就失去区分度。这里测的是
 * “这条记忆有多少内容出现在当前问题里”，短记忆命中就是高分，符合直觉。
 *
 * @param {string} memoryText 记忆条目文本
 * @param {string} query      当前用户消息
 * @returns {number}
 */
export function relevance(memoryText, query) {
  const B = bigrams(normalizeMemoryText(memoryText));
  const A = bigrams(normalizeMemoryText(query));
  if (A.size === 0 || B.size === 0) return 0;
  let inter = 0;
  for (const x of B) if (A.has(x)) inter += 1;
  return inter / B.size;
}

/**
 * 同一个事实的两个取值（端口 11434 vs 11435）：数字挖空后骨架完全相同、且没有共同数字。
 * 这种不能合并，也不能当新版本——两条都留，等用户裁决。
 * 不依赖相似度阈值，短文本也能判出来。
 */
function numbersConflict(a, b) {
  const sa = String(a ?? '');
  const sb = String(b ?? '');
  const A = numbersOf(sa);
  const B = numbersOf(sb);
  if (A.size === 0 || B.size === 0) return false;
  if (sa.replace(/\d+(?:\.\d+)?/g, '#') !== sb.replace(/\d+(?:\.\d+)?/g, '#')) return false;
  for (const x of A) if (B.has(x)) return false;
  return true;
}

const byUpdatedDesc = (a, b) => (b.updatedAt || 0) - (a.updatedAt || 0);

export class TypedMemoryStore {
  constructor({ rootDir, now = () => Date.now() } = {}) {
    if (!rootDir) throw new Error('rootDir required');
    this.rootDir = rootDir;
    this.now = now;
    this.file = path.join(rootDir, 'memory', 'typed.json');
    this.data = this.#load();
  }

  #load() {
    try {
      const d = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (!d || typeof d !== 'object' || !Array.isArray(d.entries)) {
        return { version: 1, entries: [] };
      }
      return d;
    } catch {
      return { version: 1, entries: [] };
    }
  }

  #flush() {
    writeFileAtomic(this.file, JSON.stringify(this.data, null, 2));
  }

  #insert({ id, text, normalized, verdict, source, workspaceId, now }) {
    const entry = {
      id,
      text,
      normalized,
      scope: verdict.scope,
      scopeReason: verdict.reason,
      workspaceId: verdict.scope === MEMORY_SCOPE.WORKSPACE ? workspaceId : null,
      source,
      confirmedAt: now,
      updatedAt: now,
      supersedes: null,
      supersededBy: null,
      conflict: false,
    };
    this.data.entries.push(entry);
    return entry;
  }

  /** 同一事实在 >= 2 个不同工作区出现 -> 复制一条到共享层。 */
  #maybePromote(normalized) {
    const hits = new Set(
      this.data.entries
        .filter((e) => e.normalized === normalized && e.scope === MEMORY_SCOPE.WORKSPACE && e.workspaceId)
        .map((e) => e.workspaceId),
    );
    if (hits.size < PROMOTE_AFTER_WORKSPACES) return null;

    const already = this.data.entries.find(
      (e) => e.normalized === normalized && e.scope === MEMORY_SCOPE.SHARED && !e.supersededBy,
    );
    if (already) return { ok: true, code: 'already_promoted', id: already.id };

    const first = this.data.entries.find(
      (e) => e.normalized === normalized && e.scope === MEMORY_SCOPE.WORKSPACE && !e.supersededBy,
    );
    const now = this.now();
    const entry = this.#insert({
      id: memoryId(first?.text ?? ''),
      text: first?.text ?? '',
      normalized,
      verdict: { scope: MEMORY_SCOPE.SHARED, reason: 'promoted_from_workspaces' },
      source: 'promoted',
      workspaceId: null,
      now,
    });
    return { ok: true, code: 'promoted', id: entry.id, fromWorkspaces: [...hits] };
  }

  /**
   * @param {object} args
   * @param {string} args.text
   * @param {'workspace'|'shared'|'unsure'} [args.scope] 模型建议，仅作参考
   * @param {string} [args.workspaceId]
   * @param {string} [args.source]
   * @param {boolean} [args.confirmed] 必须是 true
   */
  propose({
    text,
    scope = 'unsure',
    workspaceId = null,
    source = 'model',
    confirmed = false,
  } = {}) {
    if (!confirmed) return { ok: false, code: 'confirm_required' };

    const raw = String(text ?? '').trim();
    if (!raw) return { ok: false, code: 'empty_text' };

    const verdict = classifyScope({ text: raw, suggested: scope });
    if (verdict.scope === MEMORY_SCOPE.WORKSPACE && !workspaceId) {
      return { ok: false, code: 'workspace_required' };
    }

    const normalized = normalizeMemoryText(raw);
    const id = scopedMemoryId({ scope: verdict.scope, workspaceId, text: raw });
    const now = this.now();
    const sameBucket = (e) =>
      e.scope === verdict.scope &&
      (verdict.scope === MEMORY_SCOPE.SHARED || e.workspaceId === workspaceId);

    // 1) 完全相同：不新增，只刷新时间（按归一化文本 + 归属查，不依赖 id）
    const exact = this.data.entries.find((e) => e.normalized === normalized && !e.supersededBy && sameBucket(e));
    if (exact) {
      exact.updatedAt = now;
      this.#flush();
      return {
        ok: true,
        code: 'deduped_exact',
        id: exact.id,
        scope: exact.scope,
        scopeReason: exact.scopeReason,
        entry: { ...exact },
      };
    }

    // 2) 同主语不同取值：先判冲突（按骨架，不靠相似度阈值）
    const conflicting = this.data.entries.find(
      (e) => !e.supersededBy && sameBucket(e) && numbersConflict(e.normalized, normalized),
    );
    if (conflicting) {
      const entry = this.#insert({ id, text: raw, normalized, verdict, source, workspaceId, now });
      entry.conflict = true;
      entry.conflictsWith = conflicting.id;
      conflicting.conflict = true;
      conflicting.conflictsWith = entry.id;
      this.#flush();
      return {
        ok: true,
        code: 'conflict_recorded',
        id: entry.id,
        scope: entry.scope,
        scopeReason: entry.scopeReason,
        conflictsWith: conflicting.id,
        entry: { ...entry },
      };
    }

    // 3) 高度相似：视为同一事实的新版本
    let best = null;
    for (const e of this.data.entries) {
      if (e.supersededBy || !sameBucket(e)) continue;
      const sim = similarity(e.normalized, normalized);
      if (sim >= SIMILARITY_THRESHOLD && (!best || sim > best.sim)) best = { entry: e, sim };
    }

    if (best) {
      const entry = this.#insert({ id, text: raw, normalized, verdict, source, workspaceId, now });
      entry.supersedes = best.entry.id;
      best.entry.supersededBy = entry.id;
      best.entry.updatedAt = now;
      this.#flush();
      return {
        ok: true,
        code: 'superseded',
        id: entry.id,
        scope: entry.scope,
        scopeReason: entry.scopeReason,
        supersedes: best.entry.id,
        entry: { ...entry },
      };
    }

    // 4) 全新的：插入，必要时尝试升级
    const entry = this.#insert({ id, text: raw, normalized, verdict, source, workspaceId, now });
    const promoted = verdict.scope === MEMORY_SCOPE.WORKSPACE ? this.#maybePromote(normalized) : null;
    this.#flush();
    return {
      ok: true,
      code: 'inserted',
      id: entry.id,
      scope: entry.scope,
      scopeReason: entry.scopeReason,
      promoted,
      entry: { ...entry },
    };
  }

  /** 有效条目：未被新版本取代。 */
  #active(scope, workspaceId = null) {    return this.data.entries.filter(
      (e) =>
        e.scope === scope &&
        !e.supersededBy &&
        !e.forgottenAt &&
        (scope === MEMORY_SCOPE.SHARED || workspaceId === null || e.workspaceId === workspaceId),
    );
  }

  list({ scope = null, workspaceId = null, includeSuperseded = false } = {}) {
    return this.data.entries
      .filter((e) => (scope ? e.scope === scope : true))
      .filter((e) => (scope === MEMORY_SCOPE.WORKSPACE && workspaceId ? e.workspaceId === workspaceId : true))
      .filter((e) => (includeSuperseded ? true : !e.supersededBy && !e.forgottenAt))
      .sort(byUpdatedDesc)
      .map((e) => ({ ...e }));
  }

  /**
   * 默认检索的池子：不限定层 → 共享层 + 当前工作区；限定层就只看该层。
   * 拿不到 workspaceId 时只查共享层（宁可少返回，也不倒出所有项目）。
   */
  pool({ scope = null, workspaceId = null } = {}) {
    if (scope === MEMORY_SCOPE.SHARED) return this.list({ scope: MEMORY_SCOPE.SHARED });
    if (scope === MEMORY_SCOPE.WORKSPACE) return this.list({ scope: MEMORY_SCOPE.WORKSPACE, workspaceId });
    return [
      ...this.list({ scope: MEMORY_SCOPE.SHARED }),
      ...(workspaceId ? this.list({ scope: MEMORY_SCOPE.WORKSPACE, workspaceId }) : []),
    ];
  }

  get(id) {
    const e = this.data.entries.find((x) => x.id === id);
    return e ? { ...e } : null;
  }

  /**
   * 按 id 或 id 前缀找**当前有效**条目（注入里只给 8 位短 id，见 D57）。
   * @returns {{ok:boolean, code?:string, entry?:object}}
   */
  resolveId(prefix, { scope = null, workspaceId = null } = {}) {
    const key = String(prefix ?? '').trim().toLowerCase();
    if (!key) return { ok: false, code: 'empty_id' };
    const match = (e) =>
      String(e.id).toLowerCase().startsWith(key) &&
      !e.supersededBy &&
      !e.forgottenAt &&
      (scope === null || e.scope === scope) &&
      (scope !== MEMORY_SCOPE.WORKSPACE || workspaceId === null || e.workspaceId === workspaceId);
    const hits = this.data.entries.filter(match);
    if (hits.length === 0) return { ok: false, code: 'not_found' };
    if (hits.length > 1) return { ok: false, code: 'ambiguous' };
    return { ok: true, entry: { ...hits[0] } };
  }

  /**
   * 模型改一条记忆的正文（D57）。
   *
   * 与写入一致：**不原地改**，新版本 `supersedes` 旧的那条（旧条目留档可审计）。
   * 归属跟着被改的条目走，不允许借编辑跨层搬家。
   * @returns {{ok:boolean, code:string, id?:string, entry?:object, supersedes?:string}}
   */
  editEntry(id, { text, author = 'model', scope = null, workspaceId = null } = {}) {
    const target = this.data.entries.find(
      (e) =>
        e.id === id &&
        !e.supersededBy &&
        !e.forgottenAt &&
        (scope === null || e.scope === scope) &&
        (scope !== MEMORY_SCOPE.WORKSPACE || workspaceId === null || e.workspaceId === workspaceId),
    );
    if (!target) return { ok: false, code: 'not_found' };
    const raw = String(text ?? '').trim();
    if (!raw) return { ok: false, code: 'empty_text' };

    const normalized = normalizeMemoryText(raw);
    const now = this.now();
    if (normalized === target.normalized) {
      target.updatedAt = now;
      this.#flush();
      return { ok: true, code: 'unchanged', id: target.id, entry: { ...target } };
    }

    const newId = scopedMemoryId({ scope: target.scope, workspaceId: target.workspaceId, text: raw });
    const verdict = { scope: target.scope, reason: 'model_edit' };
    const entry = this.#insert({
      id: newId,
      text: raw,
      normalized,
      verdict,
      source: author,
      workspaceId: target.workspaceId,
      now,
    });
    entry.author = author;
    entry.supersedes = target.id;
    target.supersededBy = entry.id;
    target.updatedAt = now;
    // 改过的新版本不再挂旧的冲突标记
    entry.conflict = false;
    this.#flush();
    return { ok: true, code: 'edited', id: entry.id, supersedes: target.id, entry: { ...entry } };
  }

  /**
   * 模型忘掉一条记忆（D57）：打 `forgottenAt` 标记让它不再参与注入与检索。
   * **不物理删除**——数据留档，万一忘错了还能人工恢复。
   */
  forgetEntry(id, { author = 'model', scope = null, workspaceId = null } = {}) {
    const target = this.data.entries.find(
      (e) =>
        e.id === id &&
        !e.supersededBy &&
        !e.forgottenAt &&
        (scope === null || e.scope === scope) &&
        (scope !== MEMORY_SCOPE.WORKSPACE || workspaceId === null || e.workspaceId === workspaceId),
    );
    if (!target) return { ok: false, code: 'not_found' };
    target.forgottenAt = this.now();
    target.forgottenBy = author;
    this.#flush();
    return { ok: true, code: 'forgotten', id: target.id, entry: { ...target } };
  }

  /**
   * 用户直接写入（来自 UI）。
   *
   * 与 `propose()` 的唯一区别：**归属听用户的**（他要放共享就放共享，要放本工作区就放本工作区），
   * 不再跑 `classifyScope`。理由：那条裁决是为了拦住模型的误判；用户是权威，
   * 而且 UI 里本来就分了两栏，再自作主张改归属只会让人困惑。
   *
   * 消重/取代/冲突语义与 `propose()` 完全一致，避免同一份数据两套规则。
   * @returns {{ok:boolean, code:string, id?:string, entry?:object}}
   */
  addUserEntry({ scope, workspaceId = null, text } = {}) {
    return this.#addManual({ scope, workspaceId, text, author: 'user', reason: 'user_selected' });
  }

  /**
   * 模型直接写一条**工作区**记忆（分级放开：工作区可直写，共享层仍须用户确认）。
   *
   * 与 `addUserEntry` 共用同一套消重 / 取代 / 冲突规则，只是作者记成 `model`，
   * 方便以后审计「这条是谁写的」。共享层不放行——那会影响所有项目，
   * 必须走 `propose()` + 用户接受。
   */
  addModelEntry({ scope, workspaceId = null, text } = {}) {
    if (scope === MEMORY_SCOPE.SHARED) {
      return { ok: false, code: 'shared_requires_confirmation' };
    }
    if (scope !== MEMORY_SCOPE.WORKSPACE) return { ok: false, code: 'bad_scope' };
    return this.#addManual({ scope, workspaceId, text, author: 'model', reason: 'model_direct' });
  }

  /**
   * 手动写入的公共实现（用户 / 模型都走这里）。
   * @param {{scope:string, workspaceId?:string|null, text:string, author:string, reason:string}} input
   */
  #addManual({ scope, workspaceId = null, text, author, reason }) {
    const raw = String(text ?? '').trim();
    if (!raw) return { ok: false, code: 'empty_text' };
    if (scope !== MEMORY_SCOPE.SHARED && scope !== MEMORY_SCOPE.WORKSPACE) {
      return { ok: false, code: 'bad_scope' };
    }
    if (scope === MEMORY_SCOPE.WORKSPACE && !workspaceId) {
      return { ok: false, code: 'workspace_required' };
    }

    const normalized = normalizeMemoryText(raw);
    // 唯一 id：同一句话写进不同工作区不会撞车（见 scopedMemoryId）。
    const id = scopedMemoryId({ scope, workspaceId, text: raw });
    const now = this.now();
    const verdict = { scope, reason };
    const sameBucket = (e) =>
      e.scope === scope && (scope === MEMORY_SCOPE.SHARED || e.workspaceId === workspaceId);

    // 1) 完全相同：不新增，只刷新时间（按归一化文本 + 归属查，不依赖 id，兼容老数据）
    const exact = this.data.entries.find((e) => e.normalized === normalized && !e.supersededBy && sameBucket(e));
    if (exact) {
      exact.updatedAt = now;
      this.#flush();
      return { ok: true, code: 'deduped_exact', id: exact.id, entry: { ...exact } };
    }

    // 2) 同骨架不同取值：两条都留，互标冲突，等用户裁决
    const conflicting = this.data.entries.find(
      (e) => !e.supersededBy && sameBucket(e) && numbersConflict(e.normalized, normalized),
    );
    if (conflicting) {
      const entry = this.#insert({ id, text: raw, normalized, verdict, source: author, workspaceId, now });
      entry.author = author;
      entry.conflict = true;
      entry.conflictsWith = conflicting.id;
      conflicting.conflict = true;
      conflicting.conflictsWith = entry.id;
      conflicting.updatedAt = now;
      this.#flush();
      return { ok: true, code: 'conflict_recorded', id: entry.id, conflictsWith: conflicting.id, entry: { ...entry } };
    }

    // 3) 高度相似：作为同一事实的新版本取代旧条目（旧条目不删，只标记）
    let best = null;
    for (const e of this.data.entries) {
      if (e.supersededBy || !sameBucket(e)) continue;
      const sim = similarity(e.normalized, normalized);
      if (sim >= SIMILARITY_THRESHOLD && (!best || sim > best.sim)) best = { entry: e, sim };
    }
    if (best) {
      const entry = this.#insert({ id, text: raw, normalized, verdict, source: author, workspaceId, now });
      entry.author = author;
      entry.supersedes = best.entry.id;
      best.entry.supersededBy = entry.id;
      best.entry.updatedAt = now;
      this.#flush();
      return { ok: true, code: 'superseded', id: entry.id, supersedes: best.entry.id, entry: { ...entry } };
    }

    // 4) 全新条目（手动写入不触发跨工作区自动升级：那是"模型提议"链路的规则）
    const entry = this.#insert({ id, text: raw, normalized, verdict, source: author, workspaceId, now });
    entry.author = author;
    this.#flush();
    return { ok: true, code: 'inserted', id: entry.id, entry: { ...entry } };
  }

  /**
   * 删除一条记忆（只给 UI 用，模型没有入口）。
   *
   * 删掉“新版本”时把被它取代的旧版本恢复回来；删除时顺手清掉指向它的冲突标记，
   * 免得留下一条永远隐藏的孤儿。
   */
  removeEntry(id, { confirmed = false, scope = null, workspaceId = null } = {}) {
    if (!confirmed) return { ok: false, code: 'confirm_required' };
    // id 可能重复（历史数据里同一句话写进不同工作区会撞 id），
    // 所以允许调用方带上归属精确定位；不带归属时才退回“第一条匹配”。
    const matches = (e) =>
      e.id === id &&
      (scope === null || e.scope === scope) &&
      (scope !== MEMORY_SCOPE.WORKSPACE || workspaceId === null || e.workspaceId === workspaceId);
    const index = this.data.entries.findIndex(matches);
    if (index < 0) return { ok: false, code: 'not_found' };

    const [entry] = this.data.entries.splice(index, 1);
    let restored = null;
    if (entry.supersedes) {
      const previous = this.data.entries.find((e) => e.id === entry.supersedes);
      if (previous) {
        previous.supersededBy = null;
        previous.updatedAt = this.now();
        restored = previous.id;
      }
    }
    for (const e of this.data.entries) {
      if (e.conflictsWith === entry.id) {
        e.conflict = false;
        e.conflictsWith = null;
      }
    }
    this.#flush();
    return { ok: true, code: 'removed', id, restored };
  }

  /**
   * 按关键词检索记忆条目。
   *
   * 没有向量、没有 embedding：用字符二元组覆盖度打分，外加“精确子串必中”兜底。
   * 这样中文短词（「端口」）和英文标识符（`pnpm`）都能命中，且零外部依赖。
   *
   * @param {object} options
   * @param {string} options.query 检索词
   * @param {'shared'|'workspace'|null} [options.scope] 限定层；不传则查「共享层 + 当前工作区」
   * @param {string|null} [options.workspaceId] 限定工作区（scope=workspace，或默认检索里的本工作区）
   * @param {number} [options.limit] 最多返回条数（1~100，默认 20）
   * @returns {{ok:boolean, code?:string, items:object[], total:number}}
   */
  search({ query, scope = null, workspaceId = null, limit = 20, queryVector = null, vectorOf = null } = {}) {
    const q = String(query ?? '').trim();
    if (!q) return { ok: false, code: 'empty_query', items: [], total: 0 };
    const cap = Math.max(1, Math.min(Number(limit) || 20, 100));
    const direct = normalizeMemoryText(q);
    const qv = Array.isArray(queryVector) && queryVector.length > 0 ? queryVector : null;
    const canVector = Boolean(qv) && typeof vectorOf === 'function';
    // 不限定层时，只看「共享层 + 当前工作区」：别的项目的条目既不会被注入到这里，
    // 也不该在默认检索里混进来占名额、泄露无关项目的信息（D54）。
    const pool = this.pool({ scope, workspaceId });

    const scored = [];
    for (const entry of pool) {
      let score = relevance(entry.text, q);
      let match = score > 0 ? 'lexical' : null;
      // 精确子串必中：bigram 对极短词（如单个字、缩写）可能算成 0。
      if (direct && normalizeMemoryText(entry.text).includes(direct)) score = Math.max(score, 1);
      // 语义（可选增强，D57）：没有字面重叠但向量相近的，也能被搜出来。
      if (canVector) {
        const vec = vectorOf(entry.text);
        if (vec) {
          const sim = cosineSimilarity(qv, vec);
          if (sim >= EMBEDDING_MIN_COSINE && sim > score) {
            score = sim;
            match = 'semantic';
          }
        }
      }
      if (score <= 0) continue;
      scored.push({ entry, score, match });
    }
    scored.sort((a, b) => b.score - a.score || (b.entry.updatedAt || 0) - (a.entry.updatedAt || 0));

    return {
      ok: true,
      items: scored.slice(0, cap).map((item) => ({ ...item.entry, score: Number(item.score.toFixed(3)), match: item.match })),
      total: scored.length,
      semantic: canVector,
    };
  }

  #renderBlock(title, entries, maxBytes) {
    const lines = [];
    let used = 0;
    let truncated = 0;
    // Infinity = 不截断（预算关掉）；0 = 一条都不放（工作区 section 排除共享层用）。
    const unlimited = maxBytes === Infinity;
    for (const e of entries) {
      // 带短 id：模型看到条目就能用 lifecycle_memory_edit / forget 指到它（D57）。
      const line = `- [${String(e.id).slice(0, 8)}] ${e.text}`;
      const cost = Buffer.byteLength(line, 'utf8') + 1;
      if (!unlimited && used + cost > maxBytes) {
        truncated += 1;
        continue;
      }
      used += cost;
      lines.push(line);
    }
    if (lines.length === 0) return { text: '', truncated, total: entries.length };
    return { text: `## ${title}（${lines.length} 条）\n${lines.join('\n')}`, truncated, total: entries.length };
  }

  /**
   * 渲染成注入 systemPrompt 的文本。预算硬上限，超出的丢弃并计数（不静默丢）。
   *
   * @param {object} [options]
   * @param {string|null} [options.workspaceId]
   * @param {string|null} [options.query] 当前用户消息；给了就按相关度排序，
   *   没给就保持“最新的在前”。**不相关的条目不会丢**——它们排在后面，
   *   预算还有空间就照样注入（新记忆往往就是接下来要用的）。
   * @returns {{text:string, truncated:number, dropped:{shared:number, workspace:number},
   *            counts:{shared:number, workspace:number}, ranked:boolean}}
   */
  render({ workspaceId = null, maxSharedBytes, maxWorkspaceBytes, query = null, queryVector = null, vectorOf = null } = {}) {
    const ranked = typeof query === 'string' && query.trim() !== '';
    const qv = Array.isArray(queryVector) && queryVector.length > 0 ? queryVector : null;
    const canVector = Boolean(qv) && typeof vectorOf === 'function';
    const order = (list) => {
      if (!ranked) return list.sort(byUpdatedDesc);
      const scored = list.map((entry) => {
        let score = relevance(entry.normalized, query);
        if (canVector) {
          const vec = vectorOf(entry.text);
          if (vec) score = Math.max(score, cosineSimilarity(qv, vec));
        }
        return { entry, score };
      });
      scored.sort((a, b) => b.score - a.score || byUpdatedDesc(a.entry, b.entry));
      return scored.map((item) => item.entry);
    };

    const shared = order(this.#active(MEMORY_SCOPE.SHARED));
    const workspace = workspaceId ? order(this.#active(MEMORY_SCOPE.WORKSPACE, workspaceId)) : [];

    const s = this.#renderBlock(
      '共享记忆',
      shared,
      maxSharedBytes === undefined ? PROMPT_BUDGET.sharedBytes : maxSharedBytes,
    );
    const w = workspaceId
      ? this.#renderBlock('本工作区记忆', workspace, maxWorkspaceBytes === undefined ? PROMPT_BUDGET.workspaceBytes : maxWorkspaceBytes)
      : { text: '', truncated: 0, total: 0 };

    return {
      text: [s.text, w.text].filter(Boolean).join('\n\n'),
      truncated: s.truncated + w.truncated,
      dropped: { shared: s.truncated, workspace: w.truncated },
      counts: { shared: shared.length, workspace: workspace.length },
      ranked,
    };
  }
}
