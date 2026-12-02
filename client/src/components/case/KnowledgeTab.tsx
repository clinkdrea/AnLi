import { useEffect, useState } from 'react';
import {
  Database, RefreshCw, Plus, Search, Trash2, RotateCcw, AlertTriangle, CheckCircle2,
} from 'lucide-react';
import { api } from '../../api';

interface KbDoc {
  id: number;
  source_type: 'file' | 'note' | 'manual';
  title: string;
  file_name: string | null;
  status: string;
  error: string | null;
  chunk_count: number;
  model: string | null;
  dim: number | null;
  updated_at: string;
}

interface KbStatus {
  enabled: boolean;
  model: string;
  online: boolean;
  modelReady: boolean;
  remoteConfigured: boolean;
  error?: string;
}

const STATUS_META: Record<string, { label: string; cls: string }> = {
  pending: { label: '待索引', cls: 'bg-slate-100 text-slate-600' },
  indexing: { label: '索引中', cls: 'bg-blue-100 text-blue-700' },
  ready: { label: '已就绪', cls: 'bg-emerald-100 text-emerald-700' },
  stale: { label: '需更新', cls: 'bg-amber-100 text-amber-700' },
  failed: { label: '失败', cls: 'bg-red-100 text-red-700' },
  skipped: { label: '跳过', cls: 'bg-slate-100 text-slate-500' },
};

const SOURCE_LABEL: Record<string, string> = {
  file: '资料文件',
  note: '案情记录',
  manual: '手动文本',
};

export default function KnowledgeTab({ caseId }: { caseId: string }) {
  const [docs, setDocs] = useState<KbDoc[]>([]);
  const [stats, setStats] = useState<Record<string, number>>({});
  const [totalChunks, setTotalChunks] = useState(0);
  const [kbStatus, setKbStatus] = useState<KbStatus | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [showForm, setShowForm] = useState(false);
  const [form, setForm] = useState({ title: '', content: '' });

  const [q, setQ] = useState('');
  const [results, setResults] = useState<any[]>([]);
  const [searching, setSearching] = useState(false);

  const load = async () => {
    setLoading(true);
    try {
      const [d, s] = await Promise.all([
        api(`/cases/${caseId}/kb/docs`),
        api('/ai/kb/status'),
      ]);
      setDocs(d.docs || []);
      setStats(d.stats || {});
      setTotalChunks(d.totalChunks || 0);
      setKbStatus(s);
      setError('');
    } catch (e: any) {
      setError(e.message || '加载知识库失败');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
    const timer = setInterval(load, 10000);
    return () => clearInterval(timer);
  }, [caseId]);

  const reindex = async () => {
    if (!confirm('将重新扫描本案资料与案情记录并重建索引，可能耗时较长，确认继续？')) return;
    setBusy('reindex');
    try {
      await api(`/cases/${caseId}/kb/reindex`, { method: 'POST' });
      await load();
    } catch (e: any) {
      setError(e.message || '重建失败');
    } finally {
      setBusy('');
    }
  };

  const retry = async (id: number) => {
    setBusy(`retry-${id}`);
    try {
      await api(`/cases/${caseId}/kb/docs/${id}/retry`, { method: 'POST' });
      await load();
    } catch (e: any) {
      setError(e.message || '重试失败');
    } finally {
      setBusy('');
    }
  };

  const remove = async (id: number) => {
    if (!confirm('确认删除该知识库文档及其切片？')) return;
    setBusy(`del-${id}`);
    try {
      await api(`/cases/${caseId}/kb/docs/${id}`, { method: 'DELETE' });
      await load();
    } catch (e: any) {
      setError(e.message || '删除失败');
    } finally {
      setBusy('');
    }
  };

  const createManual = async () => {
    if (!form.title.trim() || !form.content.trim()) return;
    setBusy('create');
    try {
      await api(`/cases/${caseId}/kb/docs`, {
        method: 'POST',
        body: JSON.stringify({ title: form.title.trim(), content: form.content.trim() }),
      });
      setForm({ title: '', content: '' });
      setShowForm(false);
      await load();
    } catch (e: any) {
      setError(e.message || '新增失败');
    } finally {
      setBusy('');
    }
  };

  const search = async () => {
    if (!q.trim()) return;
    setSearching(true);
    setError('');
    try {
      const d = await api(`/cases/${caseId}/kb/search?q=${encodeURIComponent(q.trim())}`);
      setResults(d.chunks || []);
    } catch (e: any) {
      setError(e.message || '检索失败');
      setResults([]);
    } finally {
      setSearching(false);
    }
  };

  const embedReady = !!kbStatus && (kbStatus.modelReady || kbStatus.remoteConfigured);
  const docTotal = Object.values(stats).reduce((a, b) => a + b, 0);

  return (
    <div className="space-y-4">
      {/* 状态与操作 */}
      <div className="bg-white rounded shadow p-4">
        <div className="flex items-center justify-between mb-2">
          <div className="flex items-center gap-2">
            <Database className="w-5 h-5 text-amber-500" />
            <h3 className="font-bold">案件知识库</h3>
            <span className="text-xs text-slate-400">每个案件独立索引，检索结果仅在案件内使用</span>
          </div>
          <div className="flex gap-2">
            <button onClick={load} disabled={!!busy}
              className="flex items-center gap-1 text-xs px-3 py-1.5 border border-slate-300 rounded hover:bg-slate-50 disabled:opacity-50">
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} /> 刷新
            </button>
            <button onClick={reindex} disabled={!!busy}
              className="flex items-center gap-1 text-xs px-3 py-1.5 bg-amber-500 hover:bg-amber-600 text-white rounded disabled:opacity-50">
              <RotateCcw className={`w-3.5 h-3.5 ${busy === 'reindex' ? 'animate-spin' : ''}`} /> 重建索引
            </button>
            <button onClick={() => setShowForm((v) => !v)}
              className="flex items-center gap-1 text-xs px-3 py-1.5 border border-slate-300 rounded hover:bg-slate-50">
              <Plus className="w-3.5 h-3.5" /> 新增文本资料
            </button>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-slate-500">
          <span>嵌入模型：<span className="text-slate-700 font-medium">{kbStatus?.model || '—'}</span></span>
          {kbStatus && (
            embedReady
              ? <span className="flex items-center gap-1 text-emerald-600"><CheckCircle2 className="w-3.5 h-3.5" /> 可用</span>
              : <span className="flex items-center gap-1 text-red-500"><AlertTriangle className="w-3.5 h-3.5" /> 未就绪</span>
          )}
          <span>已索引片段：<span className="text-slate-700">{totalChunks}</span></span>
          <span>文档：<span className="text-slate-700">{docTotal}</span></span>
          {Object.entries(stats).map(([k, v]) => (
            <span key={k} className={`px-2 py-0.5 rounded-full ${STATUS_META[k]?.cls || 'bg-slate-100 text-slate-600'}`}>
              {STATUS_META[k]?.label || k} {v}
            </span>
          ))}
        </div>

        {kbStatus && !embedReady && (
          <div className="mt-3 text-xs text-red-600 bg-red-50 border border-red-200 rounded px-3 py-2">
            本地未检测到嵌入模型「{kbStatus.model}」。请在终端执行
            <code className="mx-1 px-1 bg-white rounded">ollama pull {kbStatus.model}</code>
            ；或配置外部 OpenAI 兼容嵌入接口。索引完成前，AI 助手仍使用原有案件上下文。
          </div>
        )}
        {error && <div className="mt-3 text-xs text-red-600">{error}</div>}

        {showForm && (
          <div className="mt-4 border rounded p-3 bg-slate-50 space-y-2">
            <input value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })}
              placeholder="资料标题，例如：争议焦点梳理"
              className="w-full border border-slate-300 rounded px-3 py-2 text-sm" />
            <textarea value={form.content} onChange={(e) => setForm({ ...form, content: e.target.value })}
              rows={5} placeholder="粘贴需要纳入案件知识库的文本…"
              className="w-full border border-slate-300 rounded px-3 py-2 text-sm" />
            <div className="flex justify-end gap-2">
              <button onClick={() => setShowForm(false)}
                className="text-xs px-3 py-1.5 border border-slate-300 rounded bg-white hover:bg-slate-50">取消</button>
              <button onClick={createManual} disabled={busy === 'create' || !form.title.trim() || !form.content.trim()}
                className="text-xs px-3 py-1.5 bg-amber-500 hover:bg-amber-600 text-white rounded disabled:opacity-50">
                {busy === 'create' ? '保存中…' : '保存并索引'}
              </button>
            </div>
          </div>
        )}
      </div>

      {/* 文档列表 */}
      <div className="bg-white rounded shadow p-4">
        <h3 className="font-bold mb-3">索引文档</h3>
        {docs.length === 0 ? (
          <div className="text-sm text-slate-400 py-8 text-center">
            暂无索引文档。点击右上角「重建索引」，自动扫描本案资料文件与案情记录。
          </div>
        ) : (
          <div className="divide-y">
            {docs.map((d) => {
              const meta = STATUS_META[d.status] || { label: d.status, cls: 'bg-slate-100 text-slate-600' };
              return (
                <div key={d.id} className="py-2.5 flex items-start gap-3">
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-sm font-medium truncate">{d.title}</span>
                      <span className="text-[11px] px-1.5 py-0.5 rounded bg-slate-100 text-slate-500">
                        {SOURCE_LABEL[d.source_type] || d.source_type}
                      </span>
                      <span className={`text-[11px] px-1.5 py-0.5 rounded-full ${meta.cls}`}>{meta.label}</span>
                      {d.status === 'ready' && (
                        <span className="text-[11px] text-slate-400">{d.chunk_count} 片段</span>
                      )}
                    </div>
                    <div className="text-[11px] text-slate-400 mt-0.5">
                      {d.updated_at}
                      {d.error ? <span className="text-red-500 ml-2">{d.error}</span> : null}
                    </div>
                  </div>
                  <div className="flex gap-1 shrink-0">
                    <button onClick={() => retry(d.id)} disabled={!!busy} title="重新索引"
                      className="text-slate-400 hover:text-amber-600 p-1 disabled:opacity-50">
                      <RefreshCw className={`w-3.5 h-3.5 ${busy === `retry-${d.id}` ? 'animate-spin' : ''}`} />
                    </button>
                    <button onClick={() => remove(d.id)} disabled={!!busy} title="删除"
                      className="text-slate-400 hover:text-red-500 p-1 disabled:opacity-50">
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* 检索测试 */}
      <div className="bg-white rounded shadow p-4">
        <h3 className="font-bold mb-3">检索测试</h3>
        <div className="flex gap-2 mb-3">
          <input value={q} onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && search()}
            placeholder="输入一个问题，看看会命中哪些案件片段…"
            className="flex-1 border border-slate-300 rounded px-3 py-2 text-sm" />
          <button onClick={search} disabled={searching || !q.trim()}
            className="flex items-center gap-1 bg-slate-700 hover:bg-slate-800 text-white px-4 py-2 rounded text-sm disabled:opacity-50">
            <Search className={`w-4 h-4 ${searching ? 'animate-pulse' : ''}`} /> 检索
          </button>
        </div>
        {results.length === 0 ? (
          <div className="text-xs text-slate-400">索引完成后，可在这里验证召回效果；结果不会发送给模型。</div>
        ) : (
          <div className="space-y-2">
            {results.map((c: any) => (
              <div key={c.chunkId} className="border rounded p-3 bg-slate-50">
                <div className="flex items-center justify-between gap-2 text-xs">
                  <span className="font-medium text-slate-700 truncate">
                    {c.title}{c.page ? ` · 第${c.page}页` : ''}{c.heading ? ` · ${c.heading}` : ''}
                  </span>
                  <span className="text-slate-400 shrink-0">
                    向量 {(c.vectorScore * 100).toFixed(0)}% · 关键词 {c.keywordScore}
                  </span>
                </div>
                <p className="text-xs text-slate-600 mt-1 line-clamp-3 whitespace-pre-wrap">{c.text}</p>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
