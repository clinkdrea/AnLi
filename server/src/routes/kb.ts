import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { db } from '../db/schema.js';
import { config } from '../config.js';
import { isCaseMember } from '../plugins/auth.js';
import { logAudit } from '../services/audit.js';
import { getEmbeddingStatus } from '../services/embeddings.js';
import { retrieve } from '../services/kb.js';
import { getDocParseDetail, KB_OCR_ENGINES } from '../services/kb-ingest.js';
import {
  retryDocParse, ensureCaseAutoIngest, pauseCaseKb, resumeCaseKb, type ParseResult,
} from '../services/kb-pipeline.js';

function canAccessCase(req: FastifyRequest, reply: FastifyReply, caseId: number): boolean {
  if (req.user!.role !== 'admin' && !isCaseMember(req.user!.id, caseId)) {
    reply.status(403).send({ error: '无权访问' });
    return false;
  }
  return true;
}

const NO_PARSE_EXT = new Set(['txt', 'md', 'markdown', 'csv', 'json', 'log', 'docx']);

// 支持 *.pdf、*判决*、?.docx 这类通配符；不含通配符时按包含匹配
function matchesKeyword(text: string, pattern: string): boolean {
  const value = String(text || '');
  const p = String(pattern || '').trim();
  if (!p) return true;
  if (!p.includes('*') && !p.includes('?')) {
    return value.toLowerCase().includes(p.toLowerCase());
  }
  const escaped = p
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`, 'i').test(value);
}

// 前端筛选用：把解析状态和索引状态合并成用户能理解的阶段
function displayStageKey(d: any): string {
  if (d.parse_status === 'failed') return 'parse_failed';
  if (d.parse_status === 'running') return 'parsing';
  if (d.parse_status === 'waiting') return 'waiting';
  if (d.parse_status === 'deferred') return 'deferred';
  if (d.parse_status === 'none') return 'parse_pending';
  if (d.status === 'ready') return 'ready';
  if (d.status === 'indexing') return 'indexing';
  if (d.status === 'failed') return 'index_failed';
  if (d.status === 'skipped') return 'waiting';
  return 'index_pending';
}

// 把 OCR 任务状态映射成前端可直接展示的解析阶段
function computeParseStatus(d: any): string {
  if (d.source_type !== 'file') return 'text';
  if (d.status === 'skipped' && String(d.error || '').includes('单次解析上限')) return 'deferred';
  if (d.status === 'ready') return 'done';
  const ext = String(d.file_name || '').toLowerCase().split('.').pop() || '';
  if (NO_PARSE_EXT.has(ext)) return 'text';

  const js = d.parse_job_status;
  if (js === 'processing' || js === 'running') return 'running';
  if (js === 'pending' || js === 'paused') return 'waiting';
  if (js === 'done') return 'done';
  if (js === 'failed' || js === 'canceled') return 'failed';
  if (d.file_ocr_status === 'done') return 'done';
  return 'none';
}

export default async function kbRoutes(app: FastifyInstance) {
  // 嵌入服务状态（全局，不包含任何案件数据）
  app.get('/api/ai/kb/status', async () => {
    const emb = await getEmbeddingStatus();
    return {
      enabled: config.KB_ENABLED,
      dim: config.EMBED_DIM || null,
      ...emb,
    };
  });

  // 案件知识库文档列表 + 状态统计
  app.get('/api/cases/:id/kb/docs', async (req, reply) => {
    const cid = Number((req.params as any).id);
    if (!canAccessCase(req, reply, cid)) return;

    // 进入知识库即自动加载本案文书资料
    ensureCaseAutoIngest(cid, req.user!.id);

    const rows = db.prepare(
      `SELECT d.id, d.source_type, d.source_id, d.title, d.status, d.error,
              d.chunk_count, d.model, d.dim, d.created_at, d.updated_at, d.parse_job_id,
              CASE WHEN d.source_type = 'file' THEN
                (SELECT f.file_name FROM file_records f WHERE f.id = CAST(d.source_id AS INTEGER))
              ELSE NULL END AS file_name,
              j.status AS parse_job_status,
              j.error_msg AS parse_error,
              j.engine AS parse_engine,
              j.total_pages AS parse_total_pages,
              (SELECT COUNT(*) FROM ocr_pages p
                WHERE p.job_id = d.parse_job_id AND p.status = 'done') AS parse_done_pages,
              o.ocr_status AS file_ocr_status
       FROM kb_docs d
       LEFT JOIN ocr_jobs j ON j.id = d.parse_job_id
       LEFT JOIN file_ocr_text o
         ON d.source_type = 'file' AND o.file_id = CAST(d.source_id AS INTEGER)
       WHERE d.case_id = ?
       ORDER BY d.updated_at DESC, d.id DESC`
    ).all(cid) as any[];

    const allDocs = rows.map((d) => ({ ...d, parse_status: computeParseStatus(d) }));
    const parseStats: Record<string, number> = {};
    for (const d of allDocs) parseStats[d.parse_status] = (parseStats[d.parse_status] || 0) + 1;

    const { type, stage, q } = req.query as any;
    let filtered = allDocs;
    if (type && type !== 'all') {
      filtered = filtered.filter((d) => d.source_type === type);
    }
    if (stage && stage !== 'all') {
      filtered = filtered.filter((d) => displayStageKey(d) === stage);
    }
    if (q && String(q).trim()) {
      filtered = filtered.filter((d) =>
        matchesKeyword(d.title, String(q)) || matchesKeyword(d.file_name, String(q))
      );
    }

    const limitRaw = Number((req.query as any).limit);
    const limit = Math.min(Math.max(Number.isFinite(limitRaw) && limitRaw > 0 ? limitRaw : 300, 1), 10_000);

    const statRows = db.prepare(
      'SELECT status, COUNT(*) AS count FROM kb_docs WHERE case_id = ? GROUP BY status'
    ).all(cid) as { status: string; count: number }[];
    const stats: Record<string, number> = {};
    for (const r of statRows) stats[r.status] = Number(r.count);
    const totalChunks = (db.prepare('SELECT COUNT(*) AS c FROM kb_chunks WHERE case_id = ?').get(cid) as any)?.c || 0;
    const caseRow = db.prepare('SELECT kb_enabled, kb_paused FROM cases WHERE id = ?').get(cid) as any;

    return {
      docs: filtered.slice(0, limit),
      total: filtered.length,
      totalAll: allDocs.length,
      parseStats,
      stats,
      totalChunks: Number(totalChunks),
      enabled: !!caseRow?.kb_enabled,
      paused: !!caseRow?.kb_paused,
    };
  });

  // 检索测试：返回命中的切片与分数，便于律师核对索引质量
  app.get('/api/cases/:id/kb/search', async (req, reply) => {
    const cid = Number((req.params as any).id);
    if (!canAccessCase(req, reply, cid)) return;

    const { q, k } = req.query as { q?: string; k?: string };
    if (!q?.trim()) return { chunks: [] };
    try {
      const chunks = await retrieve(cid, q.trim(), { k: Number(k) || config.KB_TOP_K });
      return { chunks };
    } catch (e: any) {
      return reply.status(503).send({ error: e?.message || '检索失败' });
    }
  });

  // 暂停：停止自动解析与索引，已排队的解析任务取消
  app.post('/api/cases/:id/kb/pause', async (req, reply) => {
    const cid = Number((req.params as any).id);
    if (!canAccessCase(req, reply, cid)) return;

    const r = pauseCaseKb(cid);
    logAudit(req.user!.id, 'kb_pause', 'case', cid, `cancelled=${r.cancelled}`);
    return { ok: true, paused: true, ...r };
  });

  // 开始/继续：自动加载所有文书资料
  app.post('/api/cases/:id/kb/resume', async (req, reply) => {
    const cid = Number((req.params as any).id);
    if (!canAccessCase(req, reply, cid)) return;

    resumeCaseKb(cid, req.user!.id);
    logAudit(req.user!.id, 'kb_resume', 'case', cid, '');
    return { ok: true, paused: false };
  });

  // 查看解析结果与使用的解析工具
  app.get('/api/cases/:id/kb/docs/:docId/parse-result', async (req, reply) => {
    const cid = Number((req.params as any).id);
    if (!canAccessCase(req, reply, cid)) return;

    const docId = Number((req.params as any).docId);
    const detail = await getDocParseDetail(cid, docId);
    if (!detail) return reply.status(404).send({ error: '文档不存在' });
    return detail;
  });

  // 单文档重试：解析失败会重新创建 OCR 任务；解析完成则重新索引
  app.post('/api/cases/:id/kb/docs/:docId/retry', async (req, reply) => {
    const cid = Number((req.params as any).id);
    if (!canAccessCase(req, reply, cid)) return;

    const docId = Number((req.params as any).docId);
    try {
      const parse: ParseResult = await retryDocParse(cid, docId, req.user!.id);
      return { ok: true, parse };
    } catch (e: any) {
      return reply.status(400).send({ error: e?.message || '重试失败' });
    }
  });

  // 强制重新解析：图片 / 扫描版 PDF 可指定 OCR 引擎重跑
  app.post('/api/cases/:id/kb/docs/:docId/reparse', async (req, reply) => {
    const cid = Number((req.params as any).id);
    if (!canAccessCase(req, reply, cid)) return;

    const docId = Number((req.params as any).docId);
    const body = (req.body as any) || {};
    const engine = body.engine;
    if (engine && !KB_OCR_ENGINES.includes(engine)) {
      return reply.status(400).send({ error: '不支持的解析引擎' });
    }
    const prompt = typeof body.prompt === 'string'
      ? body.prompt.trim().slice(0, 2000)
      : undefined;
    try {
      const parse: ParseResult = await retryDocParse(cid, docId, req.user!.id, {
        forceReparse: true, engine, prompt: prompt || undefined,
      });
      return { ok: true, parse };
    } catch (e: any) {
      return reply.status(400).send({ error: e?.message || '重新解析失败' });
    }
  });

}
