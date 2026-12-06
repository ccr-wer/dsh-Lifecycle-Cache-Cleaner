/**
 * 工作区笔记：每个工作区一个 Markdown 文件，只有这一件事。
 *
 * 设计取舍（0.25）：
 * - 不分层、不共享、不日志、不蒸馏、不版本、不互链——那些是"管理内容"的复杂度，
 *   不是"越用越懂你"。主线是记忆（注入 prompt），笔记只是"需要时我能查到的地方"。
 * - 正文**永不注入**，靠 note_read 按需取；不占 prompt 预算。
 * - 工作区隔离：桌面进程里插件的 workspaceId 是 profile 目录，分不开项目，
 *   所以按会话 cwd（safeWorkspaceKey）存文件。
 *
 * 存储：`<rootDir>/memory/notes/<safeKey>.md`
 */
import fs from 'node:fs';
import path from 'node:path';

import { safeWorkspaceKey } from './workspace-memory.js';
import { writeFileAtomic } from './atomic.js';

/** 单篇笔记上限（防止模型把整段对话倒进来）。 */
export const NOTE_LIMIT = 64 * 1024;

const pad = (n) => String(n).padStart(2, '0');

/** 本地时区的 YYYY-MM-DD HH:mm。笔记是给人看的，必须本地时间。 */
export function localStamp(ms) {
  const d = new Date(ms);
  return {
    date: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`,
    time: `${pad(d.getHours())}:${pad(d.getMinutes())}`,
  };
}

export class NoteStore {
  /**
   * @param {{rootDir:string, now?:() => number}} options
   */
  constructor({ rootDir, now = () => Date.now() } = {}) {
    if (!rootDir) throw new Error('rootDir required');
    this.rootDir = rootDir;
    this.now = now;
  }

  #dir() {
    return path.join(this.rootDir, 'memory', 'notes');
  }

  #file(workspaceId) {
    return path.join(this.#dir(), `${safeWorkspaceKey(String(workspaceId))}.md`);
  }

  /**
   * 读当前工作区的笔记全文。没有笔记时返回空串（不是错误）。
   * @returns {{ok:boolean, code?:string, text:string, workspaceId:string}}
   */
  read(workspaceId) {
    if (!workspaceId) return { ok: false, code: 'workspace_required', text: '', workspaceId: null };
    try {
      return { ok: true, text: fs.readFileSync(this.#file(workspaceId), 'utf8'), workspaceId: String(workspaceId) };
    } catch {
      return { ok: true, text: '', workspaceId: String(workspaceId) };
    }
  }

  /**
   * 写笔记。
   *
   * - `append`（默认）：追加一个带本地时间戳的小节，不动原文；
   * - `replace`：整体覆盖（面板编辑走这条）。
   *
   * @returns {{ok:boolean, code?:string, bytes?:number}}
   */
  write(workspaceId, text, { mode = 'append' } = {}) {
    if (!workspaceId) return { ok: false, code: 'workspace_required' };
    const body = String(text ?? '');
    if (Buffer.byteLength(body, 'utf8') > NOTE_LIMIT) {
      return { ok: false, code: 'too_large', limit: NOTE_LIMIT };
    }
    if (!body.trim()) return { ok: false, code: 'empty_text' };

    fs.mkdirSync(this.#dir(), { recursive: true });
    const file = this.#file(workspaceId);
    const { date, time } = localStamp(this.now());

    if (mode === 'replace') {
      writeFileAtomic(file, body.endsWith('\n') ? body : `${body}\n`);
    } else {
      let previous = '';
      try {
        previous = fs.readFileSync(file, 'utf8');
      } catch {
        previous = '';
      }
      const prefix = previous && !previous.endsWith('\n') ? '\n' : '';
      const section = `${prefix}\n## ${date} ${time}\n\n${body.trim()}\n`;
      writeFileAtomic(file, previous + section);
    }
    return { ok: true, code: mode, bytes: Buffer.byteLength(body, 'utf8') };
  }

  /** 列出有笔记的工作区（面板备用；当前 UI 只看当前工作区）。 */
  listWorkspaces() {
    try {
      return fs
        .readdirSync(this.#dir())
        .filter((name) => name.endsWith('.md'))
        .map((name) => ({
          key: name.slice(0, -3),
          bytes: fs.statSync(path.join(this.#dir(), name)).size,
        }))
        .sort((a, b) => b.bytes - a.bytes);
    } catch {
      return [];
    }
  }
}
