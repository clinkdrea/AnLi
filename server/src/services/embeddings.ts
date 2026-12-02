// 本地嵌入服务：优先 ollama /api/embed，兼容旧版 /api/embeddings；外部 OpenAI 兼容接口作为回退
import { config } from '../config.js';

export interface EmbeddingStatus {
  online: boolean;
  model: string;
  modelReady: boolean;
  models: string[];
  remoteConfigured: boolean;
  error?: string;
}

const BATCH_SIZE = 8;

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
      throw new Error(
        `嵌入失败：${lastErr?.message || lastErr || '未知错误'}。` +
        `请确认 ollama 已启动，并已执行 ollama pull ${config.EMBED_MODEL}`,
      );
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
  };
  try {
    const res = await fetch(`${config.OLLAMA_URL}/api/tags`, { signal: AbortSignal.timeout(3000) });
    if (!res.ok) {
      return { ...base, online: false, modelReady: false, models: [], error: `HTTP ${res.status}` };
    }
    const data = await res.json() as any;
    const models: string[] = (data.models || []).map((m: any) => String(m.name));
    const modelReady = models.some((n) => n === config.EMBED_MODEL || n.split(':')[0] === config.EMBED_MODEL);
    return { ...base, online: true, modelReady, models };
  } catch (e: any) {
    return { ...base, online: false, modelReady: false, models: [], error: e?.message || '连接失败' };
  }
}
