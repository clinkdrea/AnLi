import type { FastifyInstance } from 'fastify';
import { db } from '../db/schema.js';
import { getConversation } from '../services/ai.js';
import { agentChat } from '../services/ai-agent.js';
import { isCaseMember } from '../plugins/auth.js';

export default async function aiRoutes(app: FastifyInstance) {
  // 对话（流式用 SSE，这里简化为普通请求）
  app.post('/api/cases/:id/ai/chat', async (req, reply) => {
    const cid = Number((req.params as any).id);
    if (req.user!.role !== 'admin' && !isCaseMember(req.user!.id, cid)) {
      return reply.status(403).send({ error: '无权访问' });
    }
    const { message, model } = req.body as any;
    if (!message?.trim()) return reply.status(400).send({ error: '消息不能为空' });
    const selectedModel = typeof model === 'string' && model.trim()
      ? model.trim().slice(0, 120)
      : undefined;

    const history = getConversation(cid);
    try {
      // 统一走律师 Agent：携带案件上下文、知识库检索片段与引用
      const r = await agentChat({
        caseId: cid,
        message: message.trim(),
        history,
        model: selectedModel,
        actor: { id: req.user!.id, role: req.user!.role },
      });

      const existing = db.prepare('SELECT messages FROM ai_conversations WHERE case_id = ?').get(cid) as any;
      const allMsgs = existing ? JSON.parse(existing.messages) : [];
      allMsgs.push({ role: 'user', content: message.trim() });
      allMsgs.push({ role: 'assistant', content: r.reply, citations: r.citations });
      const payload = JSON.stringify(allMsgs.slice(-50));
      if (existing) {
        db.prepare('UPDATE ai_conversations SET model = ?, messages = ?, updated_at = datetime(\'now\') WHERE case_id = ?')
          .run(r.model, payload, cid);
      } else {
        db.prepare('INSERT INTO ai_conversations (case_id, model, messages) VALUES (?, ?, ?)')
          .run(cid, r.model, payload);
      }

      return { reply: r.reply, citations: r.citations };
    } catch (e: any) {
      return reply.status(503).send({ error: e.message });
    }
  });

  // 获取对话历史
  app.get('/api/cases/:id/ai/history', async (req, reply) => {
    const cid = Number((req.params as any).id);
    if (req.user!.role !== 'admin' && !isCaseMember(req.user!.id, cid)) {
      return reply.status(403).send({ error: '无权访问' });
    }
    const row = db.prepare('SELECT model FROM ai_conversations WHERE case_id = ?').get(cid) as any;
    return { messages: getConversation(cid), model: row?.model || null };
  });
}
