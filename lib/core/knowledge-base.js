/**
 * 工作区知识库：存放**长文档**，与「记忆」（一句话事实）分工。
 *
 * 为什么分开：
 * - 记忆会整体注入 prompt（1KB/2KB 预算），长文档塞不进去；
 * - 知识库正文**永不自动注入**，只注入标题索引，正文靠 `kb_search` / `kb_read` 按需取。
 *
 * 存储布局（按工作区隔离，复用 `safeWorkspaceKey` 的命名规则）：
 * ```
 * <rootDir>/memory/kb/<safeKey>/
 *   index.json              # [{id,title,tags,bytes,versions,createdAt,updatedAt}]
 *   docs/<id>.md            # 当前正文
 *   history/<id>/<时间戳>.md # 历史版本（只留最近 MAX_VERSIONS 个）
 * ```
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

import { safeWorkspaceKey } from './workspace-memory.js';
import { writeFileAtomic } from './atomic.js';
import { normalizeMemoryText, relevance } from './memory-store.js';

/** 单篇正文上限：超过就让调用方拆分，而不是悄悄截断。 */
export const KB_LIMITS = Object.freeze({
  title: 120,
  body: 64 * 1024,
  tags: 8,
  tag: 24,
  /** 每个文档保留的历史版本数。 */
  maxVersions: 20,
  /** 标题索引注入预算（字节）。 */
  indexBytes: 512,
  /** 标题索引最多条数。 */
  indexEntries: 20,
});

const nowDefault = () => Date.now();

/** 共享层的固定 workspaceId 哨兵：所有方法照旧传字符串，只有 #dir 特判。 */
export const SHARED_WORKSPACE = '__shared__';

/** 标题归一化：去首尾空白、压掉换行、截断。 */
function normalizeTitle(title) {
  return String(title ?? '')
    .replace(/[\r\n]+/g, ' ')
    .trim()
    .slice(0, KB_LIMITS.title);
}

/** 标签归一化：数组或逗号分隔字符串。 */
function normalizeTags(input) {
  const raw = Array.isArray(input) ? input : typeof input === 'string' ? input.split(/[,，\s]+/) : [];
  const out = [];
  for (const item of raw) {
    const tag = String(item ?? '').trim().slice(0, KB_LIMITS.tag);
    if (!tag || out.includes(tag)) continue;
    out.push(tag);
    if (out.length >= KB_LIMITS.tags) break;
  }
  return out;
}

/** 解析正文里的 `[[标题]]` 互链。只取目标标题，不校验存在性（渲染时再标缺失）。 */
export function parseLinks(body) {
  const links = [];
  const re = /\[\[([^\[\]]{1,120})\]\]/g;
  let match;
  const text = String(body ?? '');
  while ((match = re.exec(text)) !== null) {
    const target = normalizeTitle(match[1]);
    if (target && !links.includes(target)) links.push(target);
  }
  return links;
}

export class KnowledgeBase {
  /**
   * @param {{rootDir:string, now?:() => number}} options
   */
  constructor({ rootDir, now = nowDefault } = {}) {
    if (!rootDir) throw new Error('rootDir required');
    this.rootDir = rootDir;
    this.now = now;
  }

  #dir(workspaceId) {
    // 共享层用固定目录名，不复用 safeWorkspaceKey（那是给真实路径用的）。
    const key = workspaceId === SHARED_WORKSPACE ? '_shared' : safeWorkspaceKey(String(workspaceId));
    return path.join(this.rootDir, 'memory', 'kb', key);
  }

  #indexPath(workspaceId) {
    return path.join(this.#dir(workspaceId), 'index.json');
  }

  #docPath(workspaceId, id) {
    return path.join(this.#dir(workspaceId), 'docs', `${id}.md`);
  }

  #historyDir(workspaceId, id) {
    return path.join(this.#dir(workspaceId), 'history', id);
  }

  #pendingDir() {
    return path.join(this.#dir(SHARED_WORKSPACE), 'pending');
  }

  #readIndex(workspaceId) {
    try {
      const raw = fs.readFileSync(this.#indexPath(workspaceId), 'utf8');
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed?.docs) ? parsed.docs : [];
    } catch {
      return [];
    }
  }

  #writeIndex(workspaceId, docs) {
    const dir = this.#dir(workspaceId);
    fs.mkdirSync(dir, { recursive: true });
    // 存下原始 workspaceId：目录名是 safeKey（不可逆），面板要靠这个做分组标题。
    const shared = workspaceId === SHARED_WORKSPACE;
    writeFileAtomic(
      this.#indexPath(workspaceId),
      `${JSON.stringify(
        { version: 1, scope: shared ? 'shared' : 'workspace', workspaceId: shared ? null : String(workspaceId), docs },
        null,
        2,
      )}\n`,
    );
  }

  /**
   * 共享层：模型不能直接写，只能提交草稿等用户确认（与记忆的规则一致）。
   *
   * 草稿存在 `_shared/pending/<id>.json`：整篇文档（标题/标签/正文）一起排队，
   * 用户在面板里接受才落进正式 `docs/`。
   *
   * @param {object} input
   * @returns {{ok:boolean, code:string, draft?:object}}
   */
  propose({ title, body = '', tags = null } = {}) {
    const titleText = normalizeTitle(title);
    if (!titleText) return { ok: false, code: 'empty_title' };
    const bodyText = String(body ?? '');
    if (Buffer.byteLength(bodyText, 'utf8') > KB_LIMITS.body) {
      return { ok: false, code: 'body_too_large', limit: KB_LIMITS.body };
    }

    const dir = this.#pendingDir();
    fs.mkdirSync(dir, { recursive: true });
    const now = this.now();
    const id = crypto.createHash('sha256').update(`${titleText}\u0000${now}`).digest('hex').slice(0, 12);

    // 同标题的草稿只留一份（后写的覆盖先写的正文）。
    for (const name of fs.readdirSync(dir).filter((n) => n.endsWith('.json'))) {
      try {
        const existing = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
        if (existing?.title === titleText) fs.rmSync(path.join(dir, name), { force: true });
      } catch {
        /* 坏草稿不影响新草稿 */
      }
    }

    const draft = {
      id,
      title: titleText,
      tags: normalizeTags(tags),
      body: bodyText,
      createdAt: now,
      source: 'model',
    };
    writeFileAtomic(path.join(dir, `${id}.json`), `${JSON.stringify(draft, null, 2)}\n`);
    return { ok: true, code: 'queued', draft };
  }

  /** 待确认的共享草稿（新→旧）。 */
  pendingList() {
    const dir = this.#pendingDir();
    let names = [];
    try {
      names = fs.readdirSync(dir).filter((n) => n.endsWith('.json'));
    } catch {
      return [];
    }
    const out = [];
    for (const name of names) {
      try {
        out.push(JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')));
      } catch {
        /* 坏草稿跳过 */
      }
    }
    return out.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  }

  /**
   * 接受一条草稿：写进共享层正式文档（可能产生新版本）。
   * @returns {{ok:boolean, code:string, doc?:object}}
   */
  acceptPending(id) {
    const dir = this.#pendingDir();
    const file = path.join(dir, `${id}.json`);
    let draft;
    try {
      draft = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      return { ok: false, code: 'not_found' };
    }
    const written = this.write({
      workspaceId: SHARED_WORKSPACE,
      title: draft.title,
      body: draft.body,
      tags: draft.tags,
    });
    if (!written.ok) return written;
    fs.rmSync(file, { force: true });
    return written;
  }

  /** 拒绝一条草稿：直接删掉，不落库。 */
  rejectPending(id) {
    const file = path.join(this.#pendingDir(), `${id}.json`);
    try {
      fs.rmSync(file, { force: true });
      return { ok: true, code: 'rejected' };
    } catch {
      return { ok: false, code: 'not_found' };
    }
  }

  /**
   * 扫描所有工作区的知识库（面板用）。
   * @returns {Array<{workspaceId:string, key:string, docs:object[], bytes:number}>}
   */
  listWorkspaces() {
    const base = path.join(this.rootDir, 'memory', 'kb');
    let keys = [];
    try {
      keys = fs
        .readdirSync(base, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name);
    } catch {
      return [];
    }
    const out = [];
    for (const key of keys) {
      const file = path.join(base, key, 'index.json');
      try {
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
        const docs = Array.isArray(parsed?.docs) ? parsed.docs : [];
        if (docs.length === 0) continue;
        const shared = parsed?.scope === 'shared';
        out.push({
          workspaceId: shared ? SHARED_WORKSPACE : String(parsed?.workspaceId ?? key),
          scope: shared ? 'shared' : 'workspace',
          key,
          docs,
          pending: shared ? this.pendingList() : [],
          bytes: docs.reduce((sum, doc) => sum + (doc.bytes ?? 0), 0),
        });
      } catch {
        /* 坏索引跳过，不让一个工作区拖垮整个面板 */
      }
    }
    return out.sort((a, b) => a.workspaceId.localeCompare(b.workspaceId));
  }

  /**
   * 列出索引（不含正文）。
   * @param {string} workspaceId
   * @returns {Array<object>}
   */
  list(workspaceId) {
    if (!workspaceId) return [];
    return this.#readIndex(String(workspaceId)).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  }

  /**
   * 读一篇文档（含正文）。
   * @returns {{ok:boolean, code?:string, doc?:object, versions?:string[]}}
   */
  read(workspaceId, id) {
    if (!workspaceId) return { ok: false, code: 'workspace_required' };
    const key = String(id ?? '').trim();
    if (!key) return { ok: false, code: 'empty_id' };
    const docs = this.#readIndex(String(workspaceId));
    const meta = docs.find((d) => d.id === key || d.id.startsWith(key));
    if (!meta) return { ok: false, code: 'not_found' };
    let body = '';
    try {
      body = fs.readFileSync(this.#docPath(String(workspaceId), meta.id), 'utf8');
    } catch {
      body = '';
    }
    return {
      ok: true,
      doc: { ...meta, body },
      versions: this.versions(String(workspaceId), meta.id),
    };
  }

  /** 该文档的历史版本文件名（新→旧）。 */
  versions(workspaceId, id) {
    try {
      return fs
        .readdirSync(this.#historyDir(String(workspaceId), String(id)))
        .filter((name) => name.endsWith('.md'))
        .sort()
        .reverse();
    } catch {
      return [];
    }
  }

  /**
   * 读某个历史版本。
   * @returns {{ok:boolean, code?:string, body?:string}}
   */
  readVersion(workspaceId, id, version) {
    const name = String(version ?? '');
    if (!/^[0-9A-Za-z._-]+\.md$/.test(name)) return { ok: false, code: 'bad_version' };
    try {
      return { ok: true, body: fs.readFileSync(path.join(this.#historyDir(String(workspaceId), String(id)), name), 'utf8') };
    } catch {
      return { ok: false, code: 'not_found' };
    }
  }

  /**
   * 新建或更新一篇文档。
   *
   * 更新时把**旧正文**写进 history（保留最近 maxVersions 个），再覆盖当前版本。
   * 标题在同一个工作区内唯一：同标题的不同 id 会被拒绝，避免 `[[标题]]` 指向歧义。
   *
   * @param {object} input
   * @param {string} input.workspaceId
   * @param {string} [input.id] 更新已有文档时传
   * @param {string} input.title
   * @param {string} [input.body]
   * @param {string[]|string} [input.tags]
   * @returns {{ok:boolean, code:string, doc?:object}}
   */
  write({ workspaceId, id = null, title, body = '', tags = null } = {}) {
    if (!workspaceId) return { ok: false, code: 'workspace_required' };
    const titleText = normalizeTitle(title);
    if (!titleText) return { ok: false, code: 'empty_title' };
    const bodyText = String(body ?? '');
    if (Buffer.byteLength(bodyText, 'utf8') > KB_LIMITS.body) {
      return { ok: false, code: 'body_too_large', limit: KB_LIMITS.body };
    }

    const ws = String(workspaceId);
    const docs = this.#readIndex(ws);
    const now = this.now();
    // 允许传 id 前缀（与 read 一致），但必须唯一，否则会改错文档。
    let existing = null;
    if (id) {
      const hits = docs.filter((d) => d.id === id || d.id.startsWith(String(id)));
      if (hits.length === 0) return { ok: false, code: 'not_found' };
      if (hits.length > 1) return { ok: false, code: 'ambiguous', ids: hits.map((d) => d.id) };
      [existing] = hits;
    }

    // 同工作区标题唯一：更新自己时排除自己。
    const clash = docs.find((d) => d.id !== (existing?.id ?? null) && d.title === titleText);
    if (clash) return { ok: false, code: 'title_exists', id: clash.id };

    const docId = existing?.id ?? crypto.createHash('sha256').update(`${titleText}\u0000${now}`).digest('hex').slice(0, 12);
    const bodyChanged = !existing || fs.readFileSync(this.#docPath(ws, docId), 'utf8') !== bodyText;

    // 更新前先把旧正文归档（只在新正文不同且旧文件存在时做）。
    if (existing && bodyChanged) {
      try {
        const previous = fs.readFileSync(this.#docPath(ws, docId), 'utf8');
        const dir = this.#historyDir(ws, docId);
        fs.mkdirSync(dir, { recursive: true });
        writeFileAtomic(path.join(dir, `${now}.md`), previous);
        this.#pruneHistory(ws, docId);
      } catch {
        /* 旧文件缺失就不归档，不阻断新版本 */
      }
    }

    fs.mkdirSync(path.dirname(this.#docPath(ws, docId)), { recursive: true });
    writeFileAtomic(this.#docPath(ws, docId), bodyText);

    const links = parseLinks(bodyText);
    const record = {
      id: docId,
      title: titleText,
      tags: normalizeTags(tags),
      links,
      bytes: Buffer.byteLength(bodyText, 'utf8'),
      versions: existing ? (existing.versions ?? 1) + (bodyChanged ? 1 : 0) : 1,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    const next = existing ? docs.map((d) => (d.id === docId ? record : d)) : [...docs, record];
    this.#writeIndex(ws, next);
    return { ok: true, code: existing ? 'updated' : 'created', doc: record };
  }

  /** 只保留最近 maxVersions 个历史版本。 */
  #pruneHistory(workspaceId, id) {
    const dir = this.#historyDir(workspaceId, id);
    let names = [];
    try {
      names = fs.readdirSync(dir).filter((n) => n.endsWith('.md')).sort();
    } catch {
      return;
    }
    const extra = names.length - KB_LIMITS.maxVersions;
    for (let i = 0; i < extra; i += 1) {
      try {
        fs.rmSync(path.join(dir, names[i]));
      } catch {
        /* 删不掉就留着，不影响正确性 */
      }
    }
  }

  /**
   * 删除一篇文档（连同历史版本）。
   * @returns {{ok:boolean, code:string}}
   */
  remove(workspaceId, id, { confirmed = false } = {}) {
    if (!confirmed) return { ok: false, code: 'confirm_required' };
    if (!workspaceId) return { ok: false, code: 'workspace_required' };
    const ws = String(workspaceId);
    const docs = this.#readIndex(ws);
    if (!docs.some((d) => d.id === id)) return { ok: false, code: 'not_found' };
    try {
      fs.rmSync(this.#docPath(ws, id), { force: true });
      fs.rmSync(this.#historyDir(ws, id), { recursive: true, force: true });
    } catch {
      /* 文件缺失不影响索引清理 */
    }
    this.#writeIndex(ws, docs.filter((d) => d.id !== id));
    return { ok: true, code: 'removed' };
  }

  /**
   * 检索：标题 / 标签 / 正文都参与，返回带摘要的结果。
   * @param {{workspaceId:string, query:string, limit?:number}} input
   */
  search({ workspaceId, query, limit = 10 } = {}) {
    if (!workspaceId) return { ok: false, code: 'workspace_required', items: [], total: 0 };
    const q = String(query ?? '').trim();
    if (!q) return { ok: false, code: 'empty_query', items: [], total: 0 };
    const cap = Math.max(1, Math.min(Number(limit) || 10, 50));
    const ws = String(workspaceId);
    const direct = normalizeMemoryText(q);

    const hits = [];
    for (const meta of this.list(ws)) {
      let body = '';
      try {
        body = fs.readFileSync(this.#docPath(ws, meta.id), 'utf8');
      } catch {
        body = '';
      }
      const fields = [
        ['title', meta.title],
        ['tags', (meta.tags ?? []).join(' ')],
        ['body', body],
      ];
      let best = 0;
      let where = '';
      for (const [name, value] of fields) {
        if (!value) continue;
        let score = relevance(value, q);
        if (direct && normalizeMemoryText(value).includes(direct)) score = Math.max(score, 1);
        if (score > best) {
          best = score;
          where = name;
        }
      }
      if (best <= 0) continue;
      hits.push({ doc: { ...meta, snippet: makeSnippet(body, q) }, score: best, matchedIn: where });
    }
    hits.sort((a, b) => b.score - a.score || (b.doc.updatedAt || 0) - (a.doc.updatedAt || 0));
    return {
      ok: true,
      items: hits.slice(0, cap).map((h) => ({ ...h.doc, matchedIn: h.matchedIn, score: Number(h.score.toFixed(3)) })),
      total: hits.length,
    };
  }

  /**
   * 注入用的标题索引（预算 512B，最多 20 条）。没有任何文档时返回空串。
   * @param {string} workspaceId
   */
  indexText(workspaceId) {
    const docs = this.list(workspaceId);
    if (docs.length === 0) return '';
    const lines = [];
    let used = 0;
    let dropped = 0;
    for (const doc of docs) {
      if (lines.length >= KB_LIMITS.indexEntries) {
        dropped += 1;
        continue;
      }
      const line = `- ${doc.title}`;
      const cost = Buffer.byteLength(line, 'utf8') + 1;
      if (used + cost > KB_LIMITS.indexBytes) {
        dropped += 1;
        continue;
      }
      used += cost;
      lines.push(line);
    }
    if (lines.length === 0) return '';
    const more = dropped > 0 ? `（还有 ${dropped} 篇未列出）` : '';
    return `## 知识库（${docs.length} 篇，正文按需检索）${more}\n${lines.join('\n')}`;
  }
}

/** 在正文里截取命中词附近的一段作为摘要。 */
function makeSnippet(body, query, width = 120) {
  const text = String(body ?? '').replace(/\s+/g, ' ').trim();
  if (!text) return '';
  const at = text.toLowerCase().indexOf(String(query ?? '').toLowerCase());
  if (at < 0) return text.slice(0, width);
  const start = Math.max(0, at - Math.floor(width / 3));
  return `${start > 0 ? '…' : ''}${text.slice(start, start + width)}${start + width < text.length ? '…' : ''}`;
}
