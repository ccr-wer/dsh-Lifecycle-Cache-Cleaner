/**
 * 记忆的向量检索（可选增强，D57）。
 *
 * 没有任何强制依赖：只有配置了 `embedding` 源才启用；没配、调用失败、超时
 * 一律**静默退回**原来的字符 bigram 打分（D35 的「可选增强」承诺）。
 *
 * 两个来源：
 *  - `ollama`（默认）：本地 Ollama 的 POST /api/embed（失败再试旧版 /api/embeddings）
 *  - `openai`：OpenAI 兼容的 POST .../v1/embeddings
 *
 * 向量缓存在 `<rootDir>/memory/embeddings.json`，带 `fingerprint`（kind:model）。
 * 换模型 → 指纹不符 → 整批作废重算（D35 的要求）。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

import { writeFileAtomic } from './atomic.js';

/** 纯语义命中门的余弦下限。低于它的“沾边”不算命中。 */
export const EMBEDDING_MIN_COSINE = 0.3;

/** 两条向量夹角的余弦；任一为空/不等长/有非数值 → 0。 */
export function cosineSimilarity(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    const x = Number(a[i]);
    const y = Number(b[i]);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return 0;
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  if (na === 0 || nb === 0) return 0;
  return dot / Math.sqrt(na * nb);
}

/**
 * 把 config.embedding 归一成服务配置；没配 model → null（不启用）。
 * 允许字符串简写（只给 model，按 ollama 默认地址）。
 */
export function normalizeEmbeddingConfig(raw) {
  if (raw == null || raw === false || raw === true) return null;
  const value = typeof raw === 'string' ? { model: raw } : raw;
  if (typeof value !== 'object' || Array.isArray(value)) return null;
  if (value.enabled === false) return null;
  const model = String(value.model ?? '').trim();
  if (!model) return null;
  const kind = value.kind === 'openai' ? 'openai' : 'ollama';
  const defaultBase = kind === 'ollama' ? 'http://127.0.0.1:11434' : 'https://api.openai.com/v1';
  const baseUrl = String(value.baseUrl ?? defaultBase).trim().replace(/\/+$/, '');
  if (!baseUrl) return null;
  const timeoutMs = Number(value.timeoutMs) > 0 ? Number(value.timeoutMs) : 5000;
  return { kind, model, baseUrl, apiKey: String(value.apiKey ?? ''), timeoutMs };
}

/** 向量的缓存键：按文本（不是条目 id）——改字后自然换向量，同一句话共用一条。 */
export function embeddingTextKey(text) {
  return crypto.createHash('sha1').update(String(text ?? '')).digest('hex').slice(0, 20);
}

function abortSignal(ms) {
  return typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(ms) : undefined;
}

async function postJson(fetchImpl, url, body, cfg) {
  const headers = { 'content-type': 'application/json' };
  if (cfg.apiKey) headers.authorization = `Bearer ${cfg.apiKey}`;
  const res = await fetchImpl(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal: abortSignal(cfg.timeoutMs),
  });
  if (!res.ok) throw new Error(`embedding_http_${res.status}`);
  return await res.json();
}

/**
 * 调 embedding 源拿一批向量；返回与 texts 等长、同序的 number[][]。
 * 形状不对就抛错（调用方 catch 后静默降级）。
 */
export async function requestEmbeddings(cfg, texts, fetchImpl = null) {
  const impl = fetchImpl ?? globalThis.fetch;
  const list = Array.isArray(texts) ? texts.map((t) => String(t ?? '')) : [];
  if (list.length === 0) return [];

  if (cfg.kind === 'openai') {
    const url = /\/v1$/.test(cfg.baseUrl) ? `${cfg.baseUrl}/embeddings` : `${cfg.baseUrl}/v1/embeddings`;
    const body = await postJson(impl, url, { model: cfg.model, input: list }, cfg);
    const data = Array.isArray(body?.data) ? body.data : null;
    if (!data || data.length !== list.length) throw new Error('embedding_bad_response');
    return [...data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0)).map((d) => d.embedding);
  }

  // ollama 新版：POST /api/embed 支持批量 {model, input:[...]} -> {embeddings:[[..]]}
  try {
    const body = await postJson(impl, `${cfg.baseUrl}/api/embed`, { model: cfg.model, input: list }, cfg);
    if (Array.isArray(body?.embeddings) && body.embeddings.length === list.length) return body.embeddings;
  } catch (err) {
    // 404 之类：继续走旧接口；其它错也照试（旧接口会更早报错）
    if (!/embedding_http_404/.test(String(err?.message))) throw err;
  }
  // ollama 旧版：POST /api/embeddings 一次一条 {model, prompt} -> {embedding:[..]}
  const out = [];
  for (const text of list) {
    const body = await postJson(impl, `${cfg.baseUrl}/api/embeddings`, { model: cfg.model, prompt: text }, cfg);
    if (!Array.isArray(body?.embedding)) throw new Error('embedding_bad_response');
    out.push(body.embedding);
  }
  return out;
}

/**
 * 向量服务面：配置 + 内存缓存（落盘 embeddings.json）+ 失败静默。
 *
 * - `getVector(text)` 同步：缓存里有没有（注入期排序用）。
 * - `embedQuery(text)` → Promise<number[]|null>
 * - `ensureVectors(texts)` → Promise<boolean>：把没缓存的文本补齐（失败 false，原缓存保留）
 */
export class EmbeddingService {
  constructor({ rootDir = null, config = null, fetchImpl = null } = {}) {
    this.rootDir = rootDir;
    this.config = normalizeEmbeddingConfig(config);
    this.fetchImpl = fetchImpl;
    this.lastError = null;
    this.file = rootDir ? path.join(rootDir, 'memory', 'embeddings.json') : null;
    this.data = this.#load();
    if (this.config) this.#applyFingerprint();
  }

  get enabled() {
    return Boolean(this.config);
  }

  get model() {
    return this.config?.model ?? null;
  }

  get kind() {
    return this.config?.kind ?? null;
  }

  get fingerprint() {
    return this.config ? `${this.config.kind}:${this.config.model}` : null;
  }

  #load() {
    if (!this.file) return { version: 1, fingerprint: null, vectors: {} };
    try {
      const d = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (d && typeof d === 'object' && d.vectors && typeof d.vectors === 'object' && !Array.isArray(d.vectors)) {
        return d;
      }
    } catch {
      /* 没有 / 坏了：当空缓存 */
    }
    return { version: 1, fingerprint: null, vectors: {} };
  }

  #save() {
    if (!this.file) return;
    writeFileAtomic(this.file, JSON.stringify(this.data));
  }

  /** 换模型 → 指纹不符 → 整批作废（D35）。 */
  #applyFingerprint() {
    if (this.data.fingerprint === this.fingerprint) return;
    this.data = { version: 1, fingerprint: this.fingerprint, vectors: {} };
    this.#save();
  }

  getVector(text) {
    const hit = this.data.vectors[embeddingTextKey(text)];
    return Array.isArray(hit) && hit.length > 0 ? hit : null;
  }

  #setVector(text, vec) {
    this.data.vectors[embeddingTextKey(text)] = vec;
  }

  get cachedCount() {
    return Object.keys(this.data.vectors).length;
  }

  async embedQuery(text) {
    if (!this.config) return null;
    try {
      const vectors = await requestEmbeddings(this.config, [String(text ?? '')], this.fetchImpl);
      this.lastError = null;
      return Array.isArray(vectors?.[0]) ? vectors[0] : null;
    } catch (err) {
      this.lastError = String(err?.message ?? err);
      return null;
    }
  }

  /** 给一批文本补齐向量。成功 → true（能用的就进缓存），失败 → false 且 lastError 有值。 */
  async ensureVectors(texts) {
    if (!this.config) return false;
    const list = [...new Set(texts.map((t) => String(t ?? '')))];
    const missing = list.filter((t) => !this.getVector(t));
    if (missing.length === 0) return true;
    try {
      const vectors = await requestEmbeddings(this.config, missing, this.fetchImpl);
      if (!Array.isArray(vectors) || vectors.length !== missing.length) throw new Error('embedding_bad_response');
      missing.forEach((text, i) => this.#setVector(text, vectors[i]));
      this.lastError = null;
      this.#save();
      return true;
    } catch (err) {
      this.lastError = String(err?.message ?? err);
      return false;
    }
  }

  /** 删掉不再存在文本的缓存（避免无限长）。 */
  prune(texts) {
    const keep = new Set([...texts].map((t) => embeddingTextKey(t)));
    let changed = false;
    for (const key of Object.keys(this.data.vectors)) {
      if (!keep.has(key)) {
        delete this.data.vectors[key];
        changed = true;
      }
    }
    if (changed) this.#save();
    return changed;
  }
}
