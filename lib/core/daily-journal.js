/**
 * 每日日志（append-only）：按天记一条「这个工作区今天干了什么」。
 *
 * 为什么要有它（对照 WorkBuddy 的「每日日志」）：
 * 记忆是**策展稿**（一句话事实，人工/模型判断后再写）；知识库是**整理稿**（长文档）。
 * 两者都是"想清楚才写"的东西，于是「上周三我在改什么」这种流水问题没人回答。
 * 日志补的就是这一段：**自动写、只追加、不复写**，不注入 prompt，靠面板/工具回看。
 *
 * 存储：`<rootDir>/memory/journal/<safeKey>/YYYY-MM-DD.md`
 * 每行一条：`- HH:mm [来源] 内容`
 */
import fs from 'node:fs';
import path from 'node:path';

import { safeWorkspaceKey } from './workspace-memory.js';
import { SHARED_WORKSPACE } from './knowledge-base.js';

/** 单条日志的长度上限（防止把整段对话倒进来）。 */
export const JOURNAL_ENTRY_MAX = 500;
/** 单个工作区保留的天数。 */
export const JOURNAL_RETAIN_DAYS = 365;

const pad = (n) => String(n).padStart(2, '0');

/** 本地时区的 YYYY-MM-DD / HH:mm。日志是给人看的，必须用本地时间。 */
export function localStamp(ms) {
  const d = new Date(ms);
  return {
    date: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`,
    time: `${pad(d.getHours())}:${pad(d.getMinutes())}`,
  };
}

export class DailyJournal {
  /**
   * @param {{rootDir:string, now?:() => number}} options
   */
  constructor({ rootDir, now = () => Date.now() } = {}) {
    if (!rootDir) throw new Error('rootDir required');
    this.rootDir = rootDir;
    this.now = now;
  }

  #dir(workspaceId) {
    const key = workspaceId === SHARED_WORKSPACE ? '_shared' : safeWorkspaceKey(String(workspaceId));
    return path.join(this.rootDir, 'memory', 'journal', key);
  }

  #file(workspaceId, date) {
    return path.join(this.#dir(workspaceId), `${date}.md`);
  }

  /**
   * 追加一条日志。
   *
   * **只追加，绝不复写**：同一天同一内容重复调用会被去重（避免一次会话里
   * 每条消息都记一行），这是唯一会"少写"的情况。
   *
   * @param {object} input
   * @param {string} input.workspaceId
   * @param {string} input.text
   * @param {string} [input.source] user / assistant / tool / compact / session
   * @returns {{ok:boolean, code:string, date?:string, deduped?:boolean}}
   */
  append({ workspaceId, text, source = 'session' } = {}) {
    if (!workspaceId) return { ok: false, code: 'workspace_required' };
    const raw = String(text ?? '')
      .replace(/[\r\n]+/g, ' ')
      .trim()
      .slice(0, JOURNAL_ENTRY_MAX);
    if (!raw) return { ok: false, code: 'empty_text' };

    const { date, time } = localStamp(this.now());
    const dir = this.#dir(workspaceId);
    fs.mkdirSync(dir, { recursive: true });
    const file = this.#file(workspaceId, date);
    const line = `- ${time} [${source}] ${raw}`;

    let existing = '';
    try {
      existing = fs.readFileSync(file, 'utf8');
    } catch {
      existing = '';
    }

    // 当天已有同一句话就跳过（同一轮对话里反复触发很常见）。
    if (existing.includes(raw)) return { ok: true, code: 'deduped', date, deduped: true };

    // 文件不存在时先补标题行，再追加条目。
    if (existing === '') {
      fs.writeFileSync(file, `# ${date}\n\n${line}\n`, 'utf8');
      return { ok: true, code: 'appended', date, deduped: false };
    }

    const separator = existing.endsWith('\n') ? '' : '\n';
    fs.appendFileSync(file, `${separator}${line}\n`, 'utf8');
    return { ok: true, code: 'appended', date, deduped: false };
  }

  /**
   * 读某一天的日志。
   * @returns {{ok:boolean, code?:string, date:string, text:string}}
   */
  readDay(workspaceId, date) {
    if (!workspaceId) return { ok: false, code: 'workspace_required', date, text: '' };
    const day = /^\d{4}-\d{2}-\d{2}$/.test(String(date ?? '')) ? String(date) : localStamp(this.now()).date;
    try {
      return { ok: true, date: day, text: fs.readFileSync(this.#file(workspaceId, day), 'utf8') };
    } catch {
      return { ok: true, date: day, text: '' };
    }
  }

  /**
   * 列出有日志的日期（新→旧）。
   * @returns {Array<{date:string, bytes:number}>}
   */
  days(workspaceId) {
    if (!workspaceId) return [];
    let names = [];
    try {
      names = fs.readdirSync(this.#dir(workspaceId)).filter((n) => /^\d{4}-\d{2}-\d{2}\.md$/.test(n));
    } catch {
      return [];
    }
    return names
      .map((name) => {
        const date = name.slice(0, 10);
        let bytes = 0;
        try {
          bytes = fs.statSync(this.#file(workspaceId, date)).size;
        } catch {
          bytes = 0;
        }
        return { date, bytes };
      })
      .sort((a, b) => b.date.localeCompare(a.date));
  }

  /**
   * 在所有日期里做关键词检索（面板与工具共用）。
   * @returns {{ok:boolean, items:Array<{date:string,line:string}>}}
   */
  search({ workspaceId, query, limit = 20 } = {}) {
    if (!workspaceId) return { ok: false, code: 'workspace_required', items: [] };
    const needle = String(query ?? '').trim().toLowerCase();
    if (!needle) return { ok: false, code: 'empty_query', items: [] };
    const cap = Math.max(1, Math.min(Number(limit) || 20, 100));
    const items = [];
    for (const { date } of this.days(workspaceId)) {
      const text = this.readDay(workspaceId, date).text;
      for (const line of text.split('\n')) {
        if (!line.startsWith('- ')) continue;
        if (!line.toLowerCase().includes(needle)) continue;
        items.push({ date, line: line.slice(2) });
        if (items.length >= cap) return { ok: true, items };
      }
    }
    return { ok: true, items };
  }

  /**
   * 清理超过保留期的日志文件。
   * @returns {number} 删掉的文件数
   */
  prune(workspaceId, retainDays = JOURNAL_RETAIN_DAYS) {
    if (!workspaceId) return 0;
    // 边界按「保留 N 天」算：cutoff 是本地日期字符串，日期 < cutoff 才删。
    // 例：保留 1 天、今天是 2026-12-04 → 只留 12-04，12-03 及更早全删。
    const cutoff = localStamp(this.now() - (retainDays - 1) * 86400_000).date;
    let removed = 0;
    for (const { date } of this.days(workspaceId)) {
      if (date >= cutoff) continue;
      try {
        fs.rmSync(this.#file(workspaceId, date), { force: true });
        removed += 1;
      } catch {
        /* 删不掉就留着，不影响功能 */
      }
    }
    return removed;
  }
}
