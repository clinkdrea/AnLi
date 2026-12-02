// 案件知识库检索：关键词 + 向量余弦，RRF 融合后返回带来源的片段
import { db } from '../db/schema.js';
import { config } from '../config.js';
import { embedBatch } from './embeddings.js';

export interface RetrievedChunk {
  chunkId: number;
  docId: number;
  title: string;
  sourceType: string;
  heading: string | null;
  page: number | null;
  text: string;
  score: number;
  vectorScore: number;
  keywordScore: number;
}

export interface Citation {
  docId: number;
  title: string;
  heading: string | null;
  page: number | null;
}

const RRF_K = 60;
const MAX_CHUNKS = 20_000;

function blobToVec(blob: any): Float32Array | null {
  if (!blob) return null;
  const u8: Uint8Array = blob instanceof Uint8Array ? blob : new Uint8Array(blob);
  if (u8.byteLength === 0 || u8.byteLength % 4 !== 0) return null;
  const ab = u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength);
  return new Float32Array(ab as ArrayBuffer);
}

function dot(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length) return 0;
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += a[i] * b[i];
  return sum;
}

// 中文按 2 字滑窗 + 英文按词，兼顾短查询与长句
function tokenizeQuery(query: string): string[] {
  const terms = new Set<string>();
  const parts = query.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  for (const part of parts) {
    if (/[\u4e00-\u9fff]/.test(part)) {
      if (part.length <= 4) {
        terms.add(part);
      } else {
        for (let i = 0; i <= part.length - 2; i++) terms.add(part.slice(i, i + 2));
        terms.add(part.slice(0, 4));
      }
    } else if (part.length >= 2) {
      terms.add(part);
    }
  }
  return [...terms].slice(0, 40);
}

export async function retrieve(
  caseId: number,
  query: string,
  opts: { k?: number; minScore?: number } = {},
): Promise<RetrievedChunk[]> {
  const q = String(query || '').trim();
  if (!q) return [];

  const ready = db.prepare(
    "SELECT 1 FROM kb_docs WHERE case_id = ? AND status = 'ready' LIMIT 1"
  ).get(caseId);
  if (!ready) return [];

  const rows = db.prepare(
    `SELECT c.id, c.doc_id, c.chunk_index, c.heading, c.page, c.text, c.embedding, c.dim,
            d.title, d.source_type
     FROM kb_chunks c
     JOIN kb_docs d ON d.id = c.doc_id
     WHERE c.case_id = ? AND d.status = 'ready'
     ORDER BY c.id
     LIMIT ${MAX_CHUNKS}`
  ).all(caseId) as any[];
  if (!rows.length) return [];

  const [queryVec] = await embedBatch([q]);
  if (!queryVec) return [];

  const terms = tokenizeQuery(q);
  const scored = rows.map((r) => {
    const vec = blobToVec(r.embedding);
    const vectorScore = vec ? dot(queryVec, vec) : 0;
    const hay = `${r.title || ''}\n${r.text || ''}`.toLowerCase();
    let keywordScore = 0;
    for (const term of terms) {
      if (hay.includes(term)) keywordScore += 1;
      if (String(r.title || '').toLowerCase().includes(term)) keywordScore += 1;
    }
    return { row: r, vectorScore, keywordScore };
  });

  const keywordRanked = [...scored]
    .filter((x) => x.keywordScore > 0)
    .sort((a, b) => b.keywordScore - a.keywordScore)
    .slice(0, 100);
  const vectorRanked = [...scored]
    .sort((a, b) => b.vectorScore - a.vectorScore)
    .slice(0, 50);

  const merged = new Map<number, { item: (typeof scored)[number]; score: number }>();
  const add = (item: (typeof scored)[number], rank: number) => {
    const inc = 1 / (RRF_K + rank + 1);
    const cur = merged.get(item.row.id);
    if (cur) cur.score += inc;
    else merged.set(item.row.id, { item, score: inc });
  };
  keywordRanked.forEach((x, i) => add(x, i));
  vectorRanked.forEach((x, i) => add(x, i));

  const minScore = opts.minScore ?? config.KB_MIN_SCORE;
  let list = [...merged.values()]
    .filter((x) => x.item.keywordScore > 0 || x.item.vectorScore >= minScore)
    .sort((a, b) => b.score - a.score);

  // 阈值过严时兜底取向量最高的少量片段，避免完全召不回
  if (!list.length && vectorRanked.length) {
    list = vectorRanked.slice(0, 3).map((item) => ({ item, score: 0 }));
  }

  const k = Math.max(1, Math.min(opts.k ?? config.KB_TOP_K, 20));
  return list.slice(0, k).map(({ item, score }) => ({
    chunkId: item.row.id,
    docId: item.row.doc_id,
    title: item.row.title,
    sourceType: item.row.source_type,
    heading: item.row.heading || null,
    page: item.row.page ?? null,
    text: String(item.row.text || '').slice(0, 1400),
    score,
    vectorScore: item.vectorScore,
    keywordScore: item.keywordScore,
  }));
}

// 生成注入提示词的片段文本 + 去重后的引用列表
export async function buildRetrievedContext(
  caseId: number,
  query: string,
  k = config.KB_TOP_K,
): Promise<{ text: string; citations: Citation[]; count: number }> {
  const chunks = await retrieve(caseId, query, { k });
  if (!chunks.length) return { text: '', citations: [], count: 0 };

  const text = chunks.map((c, i) => {
    const loc = [
      c.page ? `第${c.page}页` : '',
      c.heading ? c.heading : '',
    ].filter(Boolean).join(' · ');
    return `[${i + 1}] 来源：${c.title}${loc ? `（${loc}）` : ''}\n${c.text}`;
  }).join('\n\n');

  const seen = new Set<string>();
  const citations: Citation[] = [];
  for (const c of chunks) {
    const key = `${c.docId}|${c.page ?? ''}|${c.heading ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    citations.push({ docId: c.docId, title: c.title, heading: c.heading, page: c.page });
  }

  return { text, citations, count: chunks.length };
}
