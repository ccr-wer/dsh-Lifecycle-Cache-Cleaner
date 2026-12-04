/**
 * 工作区记录（record）：**只有工作区层，没有共享层**。
 *
 * 两页内容、同一目录：
 *   logs/YYYY-MM-DD.md   日志——只追加，模型完成实质工作后主动写
 *   notes/..             笔记——从日志蒸馏出的策展内容，可编辑、有版本、可 [[互链]]
 *
 * 与记忆的分工：
 *   记忆 = 要点，注入 prompt（受预算约束）；
 *   记录 = 过程与沉淀，**永不注入正文**，只注入笔记标题索引，其余靠工具按需读。
 *
 * 存储：
 * ```
 * <rootDir>/memory/record/<workspaceKey>/
 *   logs/YYYY-MM-DD.md
 *   notes/index.json
 *   notes/<id>.md
 *   notes/history/<id>/<ts>.md
 * ```
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

import { safeWorkspaceKey } from './workspace-memory.js';
import { writeFileAtomic } from './atomic.js';
import { normalizeMemoryText, relevance } from './memory-store.js';

export const RECORD_LIMITS = Object.freeze({
  /** 单条日志上限（一行，防止把整段对话倒进来）。 */
  logEntry: 2000,
  /** 笔记正文上限；超过就拒绝，不悄悄截断。 */
  noteBody: 64 * 1024,
  title: 120,
  tags: 8,
  tag: 24,
  /** 每篇笔记保留的历史版本数。 */
  maxVersions: 20,
  /** 笔记标题索引注入预算（字节）。 */
  indexBytes: 512,
  /** 笔记标题索引最多条数。 */
  indexEntries: 20,
  /** 日志保留天数（超过就提示蒸馏，不自动删）。 */
  logRetainDays: 30,
});

const nowDefault = () => Date.now();
const pad = (n) => String(n).padStart(2, '0');

/** 本地时区的 YYYY-MM-DD / HH:mm。日志是给人看的，必须本地时间。 */
export function localStamp(ms) {
  const d = new Date(ms);
  return {
    date: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`,
    time: `${pad(d.getHours())}:${pad(d.getMinutes())}`,
  };
}

/** 标题归一化：去首尾空白、压掉换行、截断。 */
function normalizeTitle(title) {
  return String(title ?? '')
    .replace(/[\r\n]+/g, ' ')
    .trim()
    .slice(0, RECORD_LIMITS.title);
}

/** 标签归一化：数组或逗号分隔字符串。 */
function normalizeTags(input) {
  const raw = Array.isArray(input) ? input : typeof input === 'string' ? input.split(/[,，\s]+/) : [];
  const out = [];
  for (const item of raw) {
    const tag = String(item ?? '').trim().slice(0, RECORD_LIMITS.tag);
    if (!tag || out.includes(tag)) continue;
    out.push(tag);
    if (out.length >= RECORD_LIMITS.tags) break;
  }
  return out;
}

/** 解析正文里的 `[[标题]]` 互链。只取目标标题，不校验存在性。 */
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

export class RecordStore {
  /**
   * @param {{rootDir:string, now?:() => number}} options
   */
  constructor({ rootDir, now = nowDefault } = {}) {
    if (!rootDir) throw new Error('rootDir required');
    this.rootDir = rootDir;
    this.now = now;
  }

  #dir(workspaceId) {
    return path.join(this.rootDir, 'memory', 'record', safeWorkspaceKey(String(workspaceId)));
  }

  #logsDir(workspaceId) {
    return path.join(this.#dir(workspaceId), 'logs');
  }

  #logFile(workspaceId, date) {
    return path.join(this.#logsDir(workspaceId), `${date}.md`);
  }

  #notesDir(workspaceId) {
    return path.join(this.#dir(workspaceId), 'notes');
  }

  #indexPath(workspaceId) {
    return path.join(this.#notesDir(workspaceId), 'index.json');
  }

  #notePath(workspaceId, id) {
    return path.join(this.#notesDir(workspaceId), `${id}.md`);
  }

  #historyDir(workspaceId, id) {
    return path.join(this.#notesDir(workspaceId), 'history', id);
  }

  // ---------------------------------------------------------------- 日志

  /**
   * 追加一条日志。**只追加**；同日同内容去重（避免反复写同一句）。
   *
   * 注意：**不是每轮自动写**。调用方（模型）应只在完成有跨会话价值的
   * 实质工作后调用——建站、修 bug、出报告、定方案、用户给了长期约定。
   *
   * @returns {{ok:boolean, code:string, date?:string, deduped?:boolean}}
   */
  appendLog({ workspaceId, text, source = 'model', at = null } = {}) {
    if (!workspaceId) return { ok: false, code: 'workspace_required' };
    const raw = String(text ?? '')
      .replace(/[\r\n]+/g, ' ')
      .trim()
      .slice(0, RECORD_LIMITS.logEntry);
    if (!raw) return { ok: false, code: 'empty_text' };

    // at 用于补记（写一条“x 日做了什么”），默认当前时间。
    const { date, time } = localStamp(at === null ? this.now() : at);
    fs.mkdirSync(this.#logsDir(workspaceId), { recursive: true });
    const file = this.#logFile(workspaceId, date);
    const line = `- ${time} [${String(source).slice(0, 24)}] ${raw}`;

    let existing = '';
    try {
      existing = fs.readFileSync(file, 'utf8');
    } catch {
      existing = '';
    }
    if (existing.includes(raw)) return { ok: true, code: 'deduped', date, deduped: true };

    if (existing === '') {
      fs.writeFileSync(file, `# ${date}\n\n${line}\n`, 'utf8');
    } else {
      const separator = existing.endsWith('\n') ? '' : '\n';
      fs.appendFileSync(file, `${separator}${line}\n`, 'utf8');
    }
    return { ok: true, code: 'appended', date, deduped: false };
  }

  /** 读某一天的日志（不给日期就取最近一天）。 */
  readLog(workspaceId, date = null) {
    if (!workspaceId) return { ok: false, code: 'workspace_required', date: null, text: '' };
    const days = this.logDays(workspaceId);
    const day = /^\d{4}-\d{2}-\d{2}$/.test(String(date ?? '')) ? String(date) : days[0]?.date ?? null;
    if (!day) return { ok: true, date: null, text: '' };
    try {
      return { ok: true, date: day, text: fs.readFileSync(this.#logFile(workspaceId, day), 'utf8') };
    } catch {
      return { ok: true, date: day, text: '' };
    }
  }

  /** 有日志的日期（新→旧），附带是否已超过保留期（提示该蒸馏了）。 */
  logDays(workspaceId) {
    if (!workspaceId) return [];
    let names = [];
    try {
      names = fs.readdirSync(this.#logsDir(workspaceId)).filter((n) => /^\d{4}-\d{2}-\d{2}\.md$/.test(n));
    } catch {
      return [];
    }
    const now = localStamp(this.now()).date;
    const cutoff = localStamp(this.now() - RECORD_LIMITS.logRetainDays * 86400_000).date;
    return names
      .map((name) => {
        const date = name.slice(0, 10);
        let bytes = 0;
        try {
          bytes = fs.statSync(this.#logFile(workspaceId, date)).size;
        } catch {
          bytes = 0;
        }
        return { date, bytes, stale: date < cutoff };
      })
      .sort((a, b) => b.date.localeCompare(a.date))
      .map((d) => ({ ...d, newest: d.date === now }));
  }

  /** 在所有日志里做关键词检索。 */
  searchLog({ workspaceId, query, limit = 20 } = {}) {
    if (!workspaceId) return { ok: false, code: 'workspace_required', items: [] };
    const needle = String(query ?? '').trim().toLowerCase();
    if (!needle) return { ok: false, code: 'empty_query', items: [] };
    const cap = Math.max(1, Math.min(Number(limit) || 20, 100));
    const items = [];
    for (const { date } of this.logDays(workspaceId)) {
      const text = this.readLog(workspaceId, date).text;
      for (const line of text.split('\n')) {
        if (!line.startsWith('- ')) continue;
        if (!line.toLowerCase().includes(needle)) continue;
        items.push({ date, line: line.slice(2) });
        if (items.length >= cap) return { ok: true, items };
      }
    }
    return { ok: true, items };
  }

  /** 蒸馏完成后删掉旧日志（按天，`before` 之前的全删）。 */
  pruneLogs(workspaceId, before) {
    if (!workspaceId) return 0;
    const cutoff = /^\d{4}-\d{2}-\d{2}$/.test(String(before ?? ''))
      ? String(before)
      : localStamp(this.now() - RECORD_LIMITS.logRetainDays * 86400_000).date;
    let removed = 0;
    for (const { date } of this.logDays(workspaceId)) {
      if (date >= cutoff) continue;
      try {
        fs.rmSync(this.#logFile(workspaceId, date), { force: true });
        removed += 1;
      } catch {
        /* 删不掉就留着 */
      }
    }
    return removed;
  }

  // ---------------------------------------------------------------- 笔记

  #readIndex(workspaceId) {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.#indexPath(workspaceId), 'utf8'));
      return Array.isArray(parsed?.notes) ? parsed.notes : [];
    } catch {
      return [];
    }
  }

  #writeIndex(workspaceId, notes) {
    fs.mkdirSync(this.#notesDir(workspaceId), { recursive: true });
    writeFileAtomic(
      this.#indexPath(workspaceId),
      `${JSON.stringify({ version: 1, workspaceId: String(workspaceId), notes }, null, 2)}\n`,
    );
  }

  /** 列出笔记索引（不含正文），新→旧。 */
  listNotes(workspaceId) {
    if (!workspaceId) return [];
    return this.#readIndex(String(workspaceId)).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  }

  /** 读一篇笔记（含正文 + 历史版本列表）。 */
  readNote(workspaceId, id) {
    if (!workspaceId) return { ok: false, code: 'workspace_required' };
    const key = String(id ?? '').trim();
    if (!key) return { ok: false, code: 'empty_id' };
    const notes = this.#readIndex(String(workspaceId));
    const meta = notes.find((n) => n.id === key || n.id.startsWith(key));
    if (!meta) return { ok: false, code: 'not_found' };
    let body = '';
    try {
      body = fs.readFileSync(this.#notePath(String(workspaceId), meta.id), 'utf8');
    } catch {
      body = '';
    }
    return { ok: true, note: { ...meta, body }, versions: this.versions(String(workspaceId), meta.id) };
  }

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
   * 新建或更新一篇笔记。更新时把旧正文归档进 history。
   * 标题在同一工作区内唯一（`[[标题]]` 需要确定目标）。
   */
  writeNote({ workspaceId, id = null, title, body = '', tags = null } = {}) {
    if (!workspaceId) return { ok: false, code: 'workspace_required' };
    const titleText = normalizeTitle(title);
    if (!titleText) return { ok: false, code: 'empty_title' };
    const bodyText = String(body ?? '');
    if (Buffer.byteLength(bodyText, 'utf8') > RECORD_LIMITS.noteBody) {
      return { ok: false, code: 'body_too_large', limit: RECORD_LIMITS.noteBody };
    }

    const ws = String(workspaceId);
    const notes = this.#readIndex(ws);
    const now = this.now();

    let existing = null;
    if (id) {
      const hits = notes.filter((n) => n.id === id || n.id.startsWith(String(id)));
      if (hits.length === 0) return { ok: false, code: 'not_found' };
      if (hits.length > 1) return { ok: false, code: 'ambiguous', ids: hits.map((n) => n.id) };
      [existing] = hits;
    }

    const clash = notes.find((n) => n.id !== (existing?.id ?? null) && n.title === titleText);
    if (clash) return { ok: false, code: 'title_exists', id: clash.id };

    const noteId =
      existing?.id ?? crypto.createHash('sha256').update(`${titleText}\u0000${now}`).digest('hex').slice(0, 12);
    const bodyChanged = !existing || fs.readFileSync(this.#notePath(ws, noteId), 'utf8') !== bodyText;

    if (existing && bodyChanged) {
      try {
        const previous = fs.readFileSync(this.#notePath(ws, noteId), 'utf8');
        const dir = this.#historyDir(ws, noteId);
        fs.mkdirSync(dir, { recursive: true });
        writeFileAtomic(path.join(dir, `${now}.md`), previous);
        this.#pruneHistory(ws, noteId);
      } catch {
        /* 旧文件缺失就不归档 */
      }
    }

    fs.mkdirSync(path.dirname(this.#notePath(ws, noteId)), { recursive: true });
    writeFileAtomic(this.#notePath(ws, noteId), bodyText);

    const record = {
      id: noteId,
      title: titleText,
      tags: normalizeTags(tags),
      links: parseLinks(bodyText),
      bytes: Buffer.byteLength(bodyText, 'utf8'),
      versions: existing ? (existing.versions ?? 1) + (bodyChanged ? 1 : 0) : 1,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    const next = existing ? notes.map((n) => (n.id === noteId ? record : n)) : [...notes, record];
    this.#writeIndex(ws, next);
    return { ok: true, code: existing ? 'updated' : 'created', note: record };
  }

  #pruneHistory(workspaceId, id) {
    const dir = this.#historyDir(workspaceId, id);
    let names = [];
    try {
      names = fs.readdirSync(dir).filter((n) => n.endsWith('.md')).sort();
    } catch {
      return;
    }
    const extra = names.length - RECORD_LIMITS.maxVersions;
    for (let i = 0; i < extra; i += 1) {
      try {
        fs.rmSync(path.join(dir, names[i]));
      } catch {
        /* 删不掉就留着 */
      }
    }
  }

  /** 删除一篇笔记（连同历史版本）。 */
  removeNote(workspaceId, id, { confirmed = false } = {}) {
    if (!confirmed) return { ok: false, code: 'confirm_required' };
    if (!workspaceId) return { ok: false, code: 'workspace_required' };
    const ws = String(workspaceId);
    const notes = this.#readIndex(ws);
    if (!notes.some((n) => n.id === id)) return { ok: false, code: 'not_found' };
    try {
      fs.rmSync(this.#notePath(ws, id), { force: true });
      fs.rmSync(this.#historyDir(ws, id), { recursive: true, force: true });
    } catch {
      /* 文件缺失不影响索引清理 */
    }
    this.#writeIndex(ws, notes.filter((n) => n.id !== id));
    return { ok: true, code: 'removed' };
  }

  /** 检索笔记：标题 / 标签 / 正文。 */
  searchNotes({ workspaceId, query, limit = 10 } = {}) {
    if (!workspaceId) return { ok: false, code: 'workspace_required', items: [], total: 0 };
    const q = String(query ?? '').trim();
    if (!q) return { ok: false, code: 'empty_query', items: [], total: 0 };
    const cap = Math.max(1, Math.min(Number(limit) || 10, 50));
    const ws = String(workspaceId);
    const direct = normalizeMemoryText(q);

    const hits = [];
    for (const meta of this.listNotes(ws)) {
      let body = '';
      try {
        body = fs.readFileSync(this.#notePath(ws, meta.id), 'utf8');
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
      hits.push({ note: { ...meta, snippet: makeSnippet(body, q) }, score: best, matchedIn: where });
    }
    hits.sort((a, b) => b.score - a.score || (b.note.updatedAt || 0) - (a.note.updatedAt || 0));
    return {
      ok: true,
      items: hits.slice(0, cap).map((h) => ({ ...h.note, matchedIn: h.matchedIn, score: Number(h.score.toFixed(3)) })),
      total: hits.length,
    };
  }

  /** 面板用：列出所有工作区的笔记数与日志数。 */
  listWorkspaces() {
    const base = path.join(this.rootDir, 'memory', 'record');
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
      const dir = path.join(base, key);
      let workspaceId = key;
      let notes = [];
      try {
        const parsed = JSON.parse(fs.readFileSync(path.join(dir, 'notes', 'index.json'), 'utf8'));
        notes = Array.isArray(parsed?.notes) ? parsed.notes : [];
        workspaceId = String(parsed?.workspaceId ?? key);
      } catch {
        notes = [];
      }
      const logs = (() => {
        try {
          return fs.readdirSync(path.join(dir, 'logs')).filter((n) => /^\d{4}-\d{2}-\d{2}\.md$/.test(n)).length;
        } catch {
          return 0;
        }
      })();
      if (notes.length === 0 && logs === 0) continue;
      out.push({ workspaceId, key, notes, logDays: logs });
    }
    return out.sort((a, b) => a.workspaceId.localeCompare(b.workspaceId));
  }

  /**
   * 笔记标题索引（注入用，512B / 20 条）。没有任何笔记时返回空串。
   * 日志**不进索引**——它只是过程，不是可检索的知识。
   */
  indexText(workspaceId) {
    const notes = this.listNotes(workspaceId);
    if (notes.length === 0) return '';
    const lines = [];
    let used = 0;
    let dropped = 0;
    for (const note of notes) {
      if (lines.length >= RECORD_LIMITS.indexEntries) {
        dropped += 1;
        continue;
      }
      const line = `- ${note.title}`;
      const cost = Buffer.byteLength(line, 'utf8') + 1;
      if (used + cost > RECORD_LIMITS.indexBytes) {
        dropped += 1;
        continue;
      }
      used += cost;
      lines.push(line);
    }
    if (lines.length === 0) return '';
    const more = dropped > 0 ? `（还有 ${dropped} 篇未列出）` : '';
    return `## 记录（${notes.length} 篇，正文按需检索）${more}\n${lines.join('\n')}`;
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
