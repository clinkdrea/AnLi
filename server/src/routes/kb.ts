import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { db } from '../db/schema.js';
import { config } from '../config.js';
import { isCaseMember } from '../plugins/auth.js';
import { logAudit } from '../services/audit.js';
import { getEmbeddingStatus } from '../services/embeddings.js';
import { retrieve } from '../services/kb.js';
import {
  createManualDoc, enqueueAllSources,
} from '../services/kb-ingest.js';

function canAccessCase(req: FastifyRequest, reply: FastifyReply, caseId: number): boolean {
  if (req.user!.role !== 'admin' && !isCaseMember(req.user!.id, caseId)) {
    reply.status(403).send({ error: '无权访问' });
    return false;
  }
  return true;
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

    const docs = db.prepare(
      `SELECT d.id, d.source_type, d.source_id, d.title, d.status, d.error,
              d.chunk_count, d.model, d.dim, d.created_at, d.updated_at,
              CASE WHEN d.source_type = 'file' THEN
                (SELECT f.file_name FROM file_records f WHERE f.id = CAST(d.source_id AS INTEGER))
              ELSE NULL END AS file_name
       FROM kb_docs d
       WHERE d.case_id = ?
       ORDER BY d.updated_at DESC, d.id DESC`
    ).all(cid);

    const statRows = db.prepare(
      'SELECT status, COUNT(*) AS count FROM kb_docs WHERE case_id = ? GROUP BY status'
    ).all(cid) as { status: string; count: number }[];
    const stats: Record<string, number> = {};
    for (const r of statRows) stats[r.status] = Number(r.count);
    const totalChunks = (db.prepare('SELECT COUNT(*) AS c FROM kb_chunks WHERE case_id = ?').get(cid) as any)?.c || 0;

    return { docs, stats, totalChunks: Number(totalChunks) };
  });

  // 手动新增文本型资料
  app.post('/api/cases/:id/kb/docs', async (req, reply) => {
    const cid = Number((req.params as any).id);
    if (!canAccessCase(req, reply, cid)) return;

    const { title, content } = req.body as { title?: string; content?: string };
    if (!title?.trim()) return reply.status(400).send({ error: '标题必填' });
    if (!content?.trim()) return reply.status(400).send({ error: '内容不能为空' });

    const id = createManualDoc(cid, title.trim(), content.trim());
    logAudit(req.user!.id, 'kb_manual_create', 'kb_doc', id, `case=${cid}`);
    return reply.status(201).send({ id });
  });

  // 重建：重新发现案件文件/案情记录，并重置所有文档
  app.post('/api/cases/:id/kb/reindex', async (req, reply) => {
    const cid = Number((req.params as any).id);
    if (!canAccessCase(req, reply, cid)) return;

    const r = enqueueAllSources(cid);
    logAudit(req.user!.id, 'kb_reindex', 'case', cid, `files=${r.files}, notes=${r.notes}`);
    return { ok: true, ...r };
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

  // 单文档重试
  app.post('/api/cases/:id/kb/docs/:docId/retry', async (req, reply) => {
    const cid = Number((req.params as any).id);
    if (!canAccessCase(req, reply, cid)) return;

    const docId = Number((req.params as any).docId);
    const info = db.prepare(
      "UPDATE kb_docs SET status = 'pending', error = NULL, content_hash = '', updated_at = datetime('now') WHERE id = ? AND case_id = ?"
    ).run(docId, cid);
    if (!info.changes) return reply.status(404).send({ error: '文档不存在' });
    return { ok: true };
  });

  // 删除文档（切片随外键级联删除）
  app.delete('/api/cases/:id/kb/docs/:docId', async (req, reply) => {
    const cid = Number((req.params as any).id);
    if (!canAccessCase(req, reply, cid)) return;

    const docId = Number((req.params as any).docId);
    const info = db.prepare('DELETE FROM kb_docs WHERE id = ? AND case_id = ?').run(docId, cid);
    if (!info.changes) return reply.status(404).send({ error: '文档不存在' });
    logAudit(req.user!.id, 'kb_doc_delete', 'kb_doc', docId, `case=${cid}`);
    return { ok: true };
  });
}
