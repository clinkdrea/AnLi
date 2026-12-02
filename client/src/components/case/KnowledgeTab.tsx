import { useEffect, useRef, useState, type ChangeEvent } from 'react';
import {
  Database, RefreshCw, Plus, Search, Trash2, RotateCcw, AlertTriangle,
  CheckCircle2, Upload, Loader2,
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
  parse_status: 'text' | 'none' | 'waiting' | 'running' | 'done' | 'failed';
  parse_job_status: string | null;
  parse_error: string | null;
  parse_total_pages: number | null;
  parse_done_pages: number | null;
  file_ocr_status: string | null;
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
  skipped: { label: '等待解析', cls: 'bg-slate-100 text-slate-500' },
};

const SOURCE_LABEL: Record<string, string> = {
  file: '资料文件',
  note: '案情记录',
  manual: '手动文本',
};

function docStage(d: KbDoc): { label: string; cls: string; detail?: string } {
  if (d.parse_status === 'failed') {
    return { label: '解析失败', cls: 'bg-red-100 text-red-700', detail: d.parse_error || '可在行尾重新解析' };
  }
  if (d.parse_status === 'running') {
    const done = d.parse_done_pages || 0;
    const total = d.parse_total_pages || 1;
    return { label: '解析中', cls: 'bg-blue-100 text-blue-700', detail: `${done}/${total} 页` };
  }
  if (d.parse_status === 'waiting') {
    return { label: '排队解析', cls: 'bg-blue-50 text-blue-600' };
  }
  if (d.parse_status === 'none') {
    return { label: '待解析', cls: 'bg-amber-100 text-amber-700', detail: '点击一键入库或行尾按钮' };
  }
  if (d.status === 'ready') {
    return { label: '已就绪', cls: 'bg-emerald-100 text-emerald-700', detail: `${d.chunk_count} 片段` };
  }
  if (d.status === 'failed') {
    return { label: '索引失败', cls: 'bg-red-100 text-red-700', detail: d.error || '' };
  }
  const meta = STATUS_META[d.status] || { label: d.status, cls: 'bg-slate-100 text-slate-600' };
  return { ...meta, detail: d.error || '' };
}

export default function KnowledgeTab({ caseId }: { caseId: string }) {
  const [docs, setDocs] = useState<KbDoc[]>([]);
  const [stats, setStats] = useState<Record<string, number>>({});
  const [totalChunks, setTotalChunks] = useState(0);
  const [enabled, setEnabled] = useState(false);
  const [kbStatus, setKbStatus] = useState<KbStatus | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [showForm, setShowForm] = useState(false);
  const [form, setForm] = useState({ title: '', content: '' });

  const [q, setQ] = useState('');
  const [results, setResults] = useState<any[]>([]);
  const [searching, setSearching] = useState(false);
  const uploadRef = useRef<HTMLInputElement>(null);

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
      setEnabled(!!d.enabled);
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
    const timer = setInterval(load, 5000);
    return () => clearInterval(timer);
  }, [caseId]);

  const ingest = async () => {
    setBusy('ingest');
    setNotice('');
    try {
      const r = await api(`/cases/${caseId}/kb/reindex`, { method: 'POST' });
      const parsing = (r.parseQueued || 0) + (r.parseRunning || 0);
      setNotice(
        `已发现 ${r.files || 0} 个文件、${r.notes || 0} 条案情记录；` +
        (parsing ? `${parsing} 个文件进入自动解析，完成后会自动索引。` : '文本类资料已进入索引队列。')
      );
      await load();
    } catch (e: any) {
      setError(e.message || '入库失败');
    } finally {
      setBusy('');
    }
  };

  const upload = async (e: ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (!files?.length) return;
    setBusy('upload');
    setError('');
    try {
      const fd = new FormData();
      for (const f of files) fd.append('files', f);
      const res = await fetch(`/api/cases/${caseId}/files`, {
        method: 'POST',
        body: fd,
        credentials: 'include',
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({ error: '上传失败' }));
        throw new Error(body.error || '上传失败');
      }
      const r = await api(`/cases/${caseId}/kb/reindex`, { method: 'POST' });
      setNotice(
        `已上传 ${files.length} 个文件并开始自动解析；` +
        `${(r.parseQueued || 0) + (r.parseRunning || 0)} 个文件需要 OCR。`
      );
      await load();
    } catch (err: any) {
      setError(err.message || '上传失败');
    } finally {
      setBusy('');
      if (uploadRef.current) uploadRef.current.value = '';
    }
  };

  const retry = async (id: number) => {
    setBusy(`retry-${id}`);
    setNotice('');
    try {
      const r = await api(`/cases/${caseId}/kb/docs/${id}/retry`, { method: 'POST' });
      if (r.parse?.state === 'queued' || r.parse?.state === 'running') {
        setNotice('已重新加入解析队列，完成后会自动索引。');
      }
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
  const parseRunning = docs.filter((d) => d.parse_status === 'running').length;
  const parseWaiting = docs.filter((d) => d.parse_status === 'waiting').length;
  const parseNone = docs.filter((d) => d.parse_status === 'none').length;
  const parseFailed = docs.filter((d) => d.parse_status === 'failed').length;

  return (
    <div className="space-y-4">
      {/* 状态与操作 */}
      <div className="bg-white rounded shadow p-4">
        <div className="flex items-start justify-between gap-4 mb-2">
          <div className="flex-1 min-w-0">
            <div className="flex items-center gap-2">
              <Database className="w-5 h-5 text-amber-500" />
              <h3 className="font-bold">案件知识库</h3>
              <span className="text-xs text-slate-400">每个案件独立索引，检索结果仅在案件内使用</span>
            </div>
            <p className="text-xs text-slate-400 mt-1">
              上传或扫描后自动识别电子版/扫描件；需要 OCR 的文件在后台解析，完成后自动进入索引。
            </p>
          </div>
          <div className="flex flex-wrap justify-end gap-2 shrink-0">
            <input ref={uploadRef} type="file" multiple className="hidden" onChange={upload} />
            <button onClick={() => uploadRef.current?.click()} disabled={!!busy}
              className="flex items-center gap-1 text-xs px-3 py-1.5 border border-slate-300 rounded hover:bg-slate-50 disabled:opacity-50">
              {busy === 'upload' ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Upload className="w-3.5 h-3.5" />}
              上传资料
            </button>
            <button onClick={load} disabled={!!busy}
              className="flex items-center gap-1 text-xs px-3 py-1.5 border border-slate-300 rounded hover:bg-slate-50 disabled:opacity-50">
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} /> 刷新
            </button>
            <button onClick={ingest} disabled={!!busy}
              className="flex items-center gap-1 text-xs px-3 py-1.5 bg-amber-500 hover:bg-amber-600 text-white rounded disabled:opacity-50">
              {busy === 'ingest' ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RotateCcw className="w-3.5 h-3.5" />}
              一键入库
            </button>
            <button onClick={() => setShowForm((v) => !v)}
              className="flex items-center gap-1 text-xs px-3 py-1.5 border border-slate-300 rounded hover:bg-slate-50">
              <Plus className="w-3.5 h-3.5" /> 新增文本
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
          {parseWaiting > 0 && <span className="px-2 py-0.5 rounded-full bg-blue-50 text-blue-600">排队解析 {parseWaiting}</span>}
          {parseRunning > 0 && <span className="px-2 py-0.5 rounded-full bg-blue-100 text-blue-700">解析中 {parseRunning}</span>}
          {parseNone > 0 && <span className="px-2 py-0.5 rounded-full bg-amber-100 text-amber-700">待解析 {parseNone}</span>}
          {parseFailed > 0 && <span className="px-2 py-0.5 rounded-full bg-red-100 text-red-700">解析失败 {parseFailed}</span>}
          {Object.entries(stats).map(([k, v]) => (
            <span key={k} className={`px-2 py-0.5 rounded-full ${STATUS_META[k]?.cls || 'bg-slate-100 text-slate-600'}`}>
              {STATUS_META[k]?.label || k} {v}
            </span>
          ))}
        </div>

        {!enabled && (
          <div className="mt-3 text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded px-3 py-2">
            本案件知识库尚未启用。点击「一键入库」后，系统会解析现有资料，并自动同步后续新上传或新完成 OCR 的文件。
          </div>
        )}
        {notice && (
          <div className="mt-3 text-xs text-emerald-700 bg-emerald-50 border border-emerald-200 rounded px-3 py-2">
            {notice}
          </div>
        )}
        {kbStatus && !embedReady && (
          <div className="mt-3 text-xs text-red-600 bg-red-50 border border-red-200 rounded px-3 py-2">
            本地未检测到嵌入模型「{kbStatus.model}」。请在终端执行
            <code className="mx-1 px-1 bg-white rounded">ollama pull {kbStatus.model}</code>
            ；解析和索引完成前，AI 助手仍使用原有案件上下文。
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
        <h3 className="font-bold mb-3">文档与解析进度</h3>
        {docs.length === 0 ? (
          <div className="text-sm text-slate-400 py-8 text-center">
            暂无索引文档。点击「一键入库」自动扫描本案资料与案情记录；扫描件会在后台解析，不需要再到 OCR 页面操作。
          </div>
        ) : (
          <div className="divide-y">
            {docs.map((d) => {
              const stage = docStage(d);
              const running = d.parse_status === 'running' || d.parse_status === 'waiting';
              const pct = d.parse_total_pages
                ? Math.min(100, Math.round(((d.parse_done_pages || 0) / d.parse_total_pages) * 100))
                : 0;
              return (
                <div key={d.id} className="py-2.5 flex items-start gap-3">
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-sm font-medium truncate">{d.title}</span>
                      <span className="text-[11px] px-1.5 py-0.5 rounded bg-slate-100 text-slate-500">
                        {SOURCE_LABEL[d.source_type] || d.source_type}
                      </span>
                      <span className={`text-[11px] px-1.5 py-0.5 rounded-full ${stage.cls}`}>{stage.label}</span>
                      {stage.detail && <span className="text-[11px] text-slate-400">{stage.detail}</span>}
                    </div>
                    {(running || d.parse_status === 'failed') && d.parse_total_pages ? (
                      <div className="mt-1.5 flex items-center gap-2">
                        <div className="h-1.5 bg-slate-100 rounded-full overflow-hidden flex-1 max-w-[240px]">
                          <div className={`h-full ${d.parse_status === 'failed' ? 'bg-red-300' : 'bg-blue-400'}`} style={{ width: `${pct}%` }} />
                        </div>
                        <span className="text-[11px] text-slate-400">
                          {d.parse_done_pages || 0}/{d.parse_total_pages} 页
                        </span>
                      </div>
                    ) : null}
                    <div className="text-[11px] text-slate-400 mt-0.5">{d.updated_at}</div>
                  </div>
                  <div className="flex gap-1 shrink-0">
                    <button onClick={() => retry(d.id)} disabled={!!busy || running} title="解析/重新索引"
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
