// 本地嵌入服务：优先 ollama /api/embed，兼容旧版 /api/embeddings；外部 OpenAI 兼容接口作为回退
import { config } from '../config.js';
import { db } from '../db/schema.js';

export interface ModelPullState {
  model: string;
  status: 'pulling' | 'done' | 'error';
  completed: number;
  total: number;
  percent: number;
  statusText?: string;
  error?: string;
  startedAt: string;
  finishedAt?: string;
}

export interface EmbeddingStatus {
  online: boolean;
  model: string;
  modelReady: boolean;
  models: string[];
  remoteConfigured: boolean;
  pull?: ModelPullState | null;
  error?: string;
}

const BATCH_SIZE = 8;

// 嵌入模型自动下载（ollama /api/pull 流式），同一时间只允许一个下载任务
let pullState: ModelPullState | null = null;
let pullPromise: Promise<void> | null = null;
let lastPullAttemptAt = 0;
const PULL_RETRY_INTERVAL = 60_000;

export function getModelPullState(): ModelPullState | null {
  return pullState;
}

export function isEmbeddingModelPulling(): boolean {
  return pullState?.status === 'pulling';
}

/** 本地缺少嵌入模型时自动开始下载；已下载、正在下载或外部嵌入接口可用时跳过 */
export function ensureEmbeddingModelPull(): void {
  if (config.OPENAI_BASE_URL) return;
  if (pullPromise) return;
  if (pullState?.status === 'done') return;
  if (Date.now() - lastPullAttemptAt < PULL_RETRY_INTERVAL) return;
  lastPullAttemptAt = Date.now();
  pullPromise = pullEmbeddingModel().finally(() => { pullPromise = null; });
}

async function pullEmbeddingModel(): Promise<void> {
  const model = config.EMBED_MODEL;
  pullState = {
    model, status: 'pulling', completed: 0, total: 0, percent: 0,
    startedAt: new Date().toISOString(),
  };
  try {
    const res = await fetch(`${config.OLLAMA_URL}/api/pull`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, stream: true }),
    });
    if (!res.ok || !res.body) {
      const text = await res.text().catch(() => '');
      throw new Error(`HTTP ${res.status}${text ? `：${text.slice(0, 200)}` : ''}`);
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let evt: any;
        try { evt = JSON.parse(line); } catch { continue; }
        if (evt.error) throw new Error(String(evt.error));
        if (evt.status) pullState.statusText = String(evt.status);
        if (typeof evt.total === 'number' && evt.total > 0) {
          pullState.total = evt.total;
          pullState.completed = Number(evt.completed || 0);
          pullState.percent = Math.min(100, Math.round((pullState.completed / evt.total) * 100));
        }
      }
    }
    pullState.status = 'done';
    pullState.percent = 100;
    pullState.finishedAt = new Date().toISOString();
    // 下载期间因缺少模型而失败的索引任务重新排队，模型就绪后自动重建
    try {
      db.prepare(
        "UPDATE kb_docs SET status = 'pending', error = NULL, updated_at = datetime('now') WHERE status = 'failed' AND error LIKE '%嵌入%'"
      ).run();
    } catch {
      // 忽略：数据库异常不影响下载结果
    }
    console.log(`[Embedding] 嵌入模型 ${model} 自动下载完成`);
  } catch (e: any) {
    pullState.status = 'error';
    pullState.error = e?.message || '下载失败';
    pullState.finishedAt = new Date().toISOString();
    console.warn(`[Embedding] 嵌入模型 ${model} 自动下载失败:`, pullState.error);
  }
}

// L2 归一化：写入前归一化后，检索时点积即余弦相似度
function normalize(vec: number[]): Float32Array {
  let sum = 0;
  for (const x of vec) sum += x * x;
  const norm = Math.sqrt(sum) || 1;
  const out = new Float32Array(vec.length);
  for (let i = 0; i < vec.length; i++) out[i] = vec[i] / norm;
  return out;
}

async function fetchOllamaBatch(texts: string[]): Promise<number[][]> {
  const res = await fetch(`${config.OLLAMA_URL}/api/embed`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: config.EMBED_MODEL, input: texts }),
    signal: AbortSignal.timeout(120_000),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`ollama 嵌入接口返回 ${res.status}${text ? `：${text.slice(0, 200)}` : ''}`);
  }
  const data = await res.json() as any;
  const arr = data.embeddings;
  if (!Array.isArray(arr) || !arr.length) throw new Error('ollama 未返回 embeddings');
  return arr as number[][];
}

async function fetchOllamaSingle(text: string): Promise<number[]> {
  const res = await fetch(`${config.OLLAMA_URL}/api/embeddings`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: config.EMBED_MODEL, prompt: text }),
    signal: AbortSignal.timeout(120_000),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`ollama 嵌入接口返回 ${res.status}${body ? `：${body.slice(0, 200)}` : ''}`);
  }
  const data = await res.json() as any;
  const vec = data.embedding;
  if (!Array.isArray(vec) || !vec.length) throw new Error('ollama 未返回 embedding');
  return vec as number[];
}

async function fetchRemoteBatch(texts: string[]): Promise<number[][]> {
  const res = await fetch(`${config.OPENAI_BASE_URL}/embeddings`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${config.OPENAI_API_KEY}`,
    },
    body: JSON.stringify({ model: config.OPENAI_EMBED_MODEL, input: texts }),
    signal: AbortSignal.timeout(120_000),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`外部嵌入接口返回 ${res.status}${text ? `：${text.slice(0, 200)}` : ''}`);
  }
  const data = await res.json() as any;
  const arr = data.data;
  if (!Array.isArray(arr) || !arr.length) throw new Error('外部嵌入接口未返回 data');
  return arr.map((x: any) => x.embedding as number[]);
}

// 批量嵌入：返回已归一化的 Float32Array，顺序与输入一致
export async function embedBatch(texts: string[]): Promise<Float32Array[]> {
  if (!texts.length) return [];
  const out: Float32Array[] = [];

  for (let i = 0; i < texts.length; i += BATCH_SIZE) {
    const part = texts.slice(i, i + BATCH_SIZE);
    let raw: number[][] | null = null;
    let lastErr: any = null;

    try {
      raw = await fetchOllamaBatch(part);
    } catch (e: any) {
      lastErr = e;
      // 兼容不支持 /api/embed 的旧版 ollama：逐条走 /api/embeddings
      try {
        const single: number[][] = [];
        for (const t of part) single.push(await fetchOllamaSingle(t));
        raw = single;
      } catch (e2: any) {
        lastErr = e2;
      }
    }

    // 本地不可用且配置了外部接口时回退
    if (!raw && config.OPENAI_BASE_URL) {
      raw = await fetchRemoteBatch(part);
      lastErr = null;
    }

    if (!raw) {
      // 本地缺少模型时自动开始下载，避免用户手动执行 ollama pull
      if (!config.OPENAI_BASE_URL) ensureEmbeddingModelPull();
      const hint = isEmbeddingModelPulling()
        ? `已自动开始下载嵌入模型「${config.EMBED_MODEL}」，下载完成后会自动继续索引`
        : `请确认 ollama 已启动，并已执行 ollama pull ${config.EMBED_MODEL}`;
      throw new Error(`嵌入失败：${lastErr?.message || lastErr || '未知错误'}。${hint}`);
    }
    if (raw.length !== part.length) {
      throw new Error(`嵌入返回条数不匹配：期望 ${part.length}，实际 ${raw.length}`);
    }

    for (const vec of raw) {
      if (!Array.isArray(vec) || !vec.length) throw new Error('嵌入向量为空');
      if (config.EMBED_DIM && vec.length !== config.EMBED_DIM) {
        throw new Error(`嵌入维度 ${vec.length} 与 EMBED_DIM=${config.EMBED_DIM} 不一致，请修正配置后重建索引`);
      }
      out.push(normalize(vec));
    }
  }

  return out;
}

// 嵌入模型在线状态与已安装模型列表（供前端提示）
export async function getEmbeddingStatus(): Promise<EmbeddingStatus> {
  const base = {
    model: config.EMBED_MODEL,
    remoteConfigured: !!config.OPENAI_BASE_URL,
    pull: pullState,
  };
  try {
    const res = await fetch(`${config.OLLAMA_URL}/api/tags`, { signal: AbortSignal.timeout(3000) });
    if (!res.ok) {
      return { ...base, online: false, modelReady: false, models: [], error: `HTTP ${res.status}` };
    }
    const data = await res.json() as any;
    const models: string[] = (data.models || []).map((m: any) => String(m.name));
    const modelReady = models.some((n) => n === config.EMBED_MODEL || n.split(':')[0] === config.EMBED_MODEL);
    // 使用时自动补齐：打开知识库/索引时检测到缺失即后台下载
    if (!modelReady) ensureEmbeddingModelPull();
    return { ...base, online: true, modelReady, models };
  } catch (e: any) {
    return { ...base, online: false, modelReady: false, models: [], error: e?.message || '连接失败' };
  }
}
