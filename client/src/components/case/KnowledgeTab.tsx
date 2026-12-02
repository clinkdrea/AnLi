import { useEffect, useState } from 'react';
import {
  Database, RefreshCw, Search, Trash2, RotateCcw, AlertTriangle,
  CheckCircle2, Loader2, Square,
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
  parse_status: 'text' | 'none' | 'waiting' | 'running' | 'done' | 'failed' | 'deferred';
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
  if (d.parse_status === 'deferred') {
    return { label: '待分批', cls: 'bg-amber-100 text-amber-700', detail: '超过单次解析上限' };
  }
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
    return { label: '待解析', cls: 'bg-amber-100 text-amber-700' };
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
  const [totalDocs, setTotalDocs] = useState(0);
  const [parseStats, setParseStats] = useState<Record<string, number>>({});
  const [stats, setStats] = useState<Record<string, number>>({});
  const [totalChunks, setTotalChunks] = useState(0);
  const [enabled, setEnabled] = useState(false);
  const [kbStatus, setKbStatus] = useState<KbStatus | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [showAll, setShowAll] = useState(false);

  const [q, setQ] = useState('');
  const [results, setResults] = useState<any[]>([]);
  const [searching, setSearching] = useState(false);

  const load = async () => {
    setLoading(true);
    try {
      const limit = showAll ? 10000 : 300;
      const [d, s] = await Promise.all([
        api(`/cases/${caseId}/kb/docs?limit=${limit}`),
        api('/ai/kb/status'),
      ]);
      setDocs(d.docs || []);
      setTotalDocs(d.total || 0);
      setParseStats(d.parseStats || {});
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
    const timer = setInterval(load, 10000);
    return () => clearInterval(timer);
  }, [caseId, showAll]);

  const ingest = async () => {
    setBusy('ingest');
    setNotice('');
    try {
      const r = await api(`/cases/${caseId}/kb/reindex`, { method: 'POST' });
      const parts = [`已发现 ${r.files || 0} 个文件、${r.notes || 0} 条案情记录`];
      if (r.parseQueued) parts.push(`${r.parseQueued} 个进入解析`);
      if (r.parseDeferred) parts.push(`${r.parseDeferred} 个超出单次上限，可再次点击分批处理`);
      if (r.backlog) parts.push(`当前已有 ${r.backlog} 个待解析任务`);
      setNotice(parts.join('；') + '。');
      await load();
    } catch (e: any) {
      setError(e.message || '入库失败');
    } finally {
      setBusy('');
    }
  };

  const stopParse = async () => {
    if (!confirm('将取消本案所有排队/进行中的解析任务，确认继续？')) return;
    setBusy('stop');
    setNotice('');
    try {
      const r = await api(`/cases/${caseId}/kb/cancel-parse`, { method: 'POST' });
      setNotice(`已停止 ${r.cancelled || 0} 个解析任务，可稍后重新点击「一键入库」。`);
      await load();
    } catch (e: any) {
      setError(e.message || '停止解析失败');
    } finally {
      setBusy('');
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
  const docTotal = totalDocs;
  const parseWaiting = parseStats.waiting || 0;
  const parseRunning = parseStats.running || 0;
  const parseNone = parseStats.none || 0;
  const parseFailed = parseStats.failed || 0;
  const parseDeferred = parseStats.deferred || 0;
  const canStop = parseWaiting + parseRunning > 0;

  return (
    <div className="grid grid-cols-1 xl:grid-cols-[300px_minmax(0,1fr)_360px] gap-4 xl:h-full xl:min-h-0 xl:grid-rows-1">
      {/* 左：状态与操作 */}
      <div className="bg-white rounded shadow flex flex-col xl:h-full xl:min-h-0 xl:overflow-hidden">
        <div className="shrink-0 p-4 pb-2">
          <div className="flex items-center gap-2">
            <Database className="w-5 h-5 text-amber-500" />
            <h3 className="font-bold">案件知识库</h3>
          </div>
          <p className="text-xs text-slate-400 mt-1 leading-relaxed">
            数据来源：案件「文书资料」中的文件。请在「文书资料」Tab 上传和管理文件，这里只负责解析、索引和检索。
          </p>
        </div>

        <div className="flex-1 min-h-0 px-4 pb-4 space-y-3 xl:overflow-y-auto">
        <div className="space-y-2">
          <button onClick={ingest} disabled={!!busy}
            className="w-full flex items-center justify-center gap-1 text-xs px-3 py-2 bg-amber-500 hover:bg-amber-600 text-white rounded disabled:opacity-50">
            {busy === 'ingest' ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RotateCcw className="w-3.5 h-3.5" />}
            一键入库
          </button>
          {canStop && (
            <button onClick={stopParse} disabled={!!busy}
              className="w-full flex items-center justify-center gap-1 text-xs px-3 py-2 border border-red-300 text-red-600 hover:bg-red-50 rounded disabled:opacity-50">
              {busy === 'stop' ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Square className="w-3.5 h-3.5" />}
              停止待解析
            </button>
          )}
          <button onClick={load} disabled={!!busy}
            className="w-full flex items-center justify-center gap-1 text-xs px-3 py-2 border border-slate-300 rounded hover:bg-slate-50 disabled:opacity-50">
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} /> 刷新状态
          </button>
        </div>

        <div className="text-xs text-slate-500 space-y-1 border-t pt-3">
          <div className="flex items-center justify-between">
            <span>嵌入模型</span>
            <span className="text-slate-700 font-medium">{kbStatus?.model || '—'}</span>
          </div>
          <div className="flex items-center justify-between">
            <span>模型状态</span>
            {kbStatus && (embedReady
              ? <span className="flex items-center gap-1 text-emerald-600"><CheckCircle2 className="w-3.5 h-3.5" /> 可用</span>
              : <span className="flex items-center gap-1 text-red-500"><AlertTriangle className="w-3.5 h-3.5" /> 未就绪</span>)}
          </div>
          <div className="flex items-center justify-between">
            <span>已索引片段</span><span className="text-slate-700">{totalChunks}</span>
          </div>
          <div className="flex items-center justify-between">
            <span>文档总数</span><span className="text-slate-700">{docTotal}</span>
          </div>
        </div>

        <div className="flex flex-wrap gap-1.5 text-[11px]">
          {parseWaiting > 0 && <span className="px-2 py-0.5 rounded-full bg-blue-50 text-blue-600">排队 {parseWaiting}</span>}
          {parseRunning > 0 && <span className="px-2 py-0.5 rounded-full bg-blue-100 text-blue-700">解析中 {parseRunning}</span>}
          {parseNone > 0 && <span className="px-2 py-0.5 rounded-full bg-amber-100 text-amber-700">待解析 {parseNone}</span>}
          {parseDeferred > 0 && <span className="px-2 py-0.5 rounded-full bg-amber-50 text-amber-700">待分批 {parseDeferred}</span>}
          {parseFailed > 0 && <span className="px-2 py-0.5 rounded-full bg-red-100 text-red-700">失败 {parseFailed}</span>}
          {Object.entries(stats).map(([k, v]) => (
            <span key={k} className={`px-2 py-0.5 rounded-full ${STATUS_META[k]?.cls || 'bg-slate-100 text-slate-600'}`}>
              {STATUS_META[k]?.label || k} {v}
            </span>
          ))}
        </div>

        {!enabled && (
          <div className="text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded px-3 py-2">
            本案件知识库尚未启用。点击「一键入库」后，系统会解析现有资料，并自动同步后续新上传或新完成 OCR 的文件。
          </div>
        )}
        {notice && (
          <div className="text-xs text-emerald-700 bg-emerald-50 border border-emerald-200 rounded px-3 py-2">
            {notice}
          </div>
        )}
        {kbStatus && !embedReady && (
          <div className="text-xs text-red-600 bg-red-50 border border-red-200 rounded px-3 py-2">
            本地未检测到嵌入模型「{kbStatus.model}」。请执行
            <code className="mx-1 px-1 bg-white rounded">ollama pull {kbStatus.model}</code>。
          </div>
        )}
        {error && <div className="text-xs text-red-600">{error}</div>}
        </div>
      </div>

      {/* 中：文档与解析进度 */}
      <div className="bg-white rounded shadow flex flex-col min-w-0 xl:h-full xl:min-h-0 xl:overflow-hidden">
        <div className="shrink-0 p-4 pb-2 flex items-center justify-between gap-3">
          <div>
            <h3 className="font-bold">文档与解析进度</h3>
            <p className="text-[11px] text-slate-400 mt-0.5">
              共 {totalDocs} 条，当前显示 {docs.length} 条
            </p>
          </div>
          {totalDocs > docs.length && (
            <button onClick={() => setShowAll((v) => !v)}
              className="text-xs px-3 py-1.5 border border-slate-300 rounded hover:bg-slate-50 shrink-0">
              {showAll ? '只看最近' : '显示全部'}
            </button>
          )}
        </div>

        <div className="flex-1 min-h-0 px-4 pb-4 xl:overflow-y-auto">
        {docs.length === 0 ? (
          <div className="text-sm text-slate-400 py-12 text-center leading-relaxed">
            暂无索引文档。请先在「文书资料」中上传文件，再点击左侧「一键入库」；扫描件会在后台自动解析，不需要再到 OCR 页面操作。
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
                          <div className={`h-full ${d.parse_status === 'failed' ? 'bg-red-300' : 'bg-blue-400'}`}
                            style={{ width: `${pct}%` }} />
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
      </div>

      {/* 右：检索测试 */}
      <div className="bg-white rounded shadow flex flex-col xl:h-full xl:min-h-0 xl:overflow-hidden">
        <div className="shrink-0 p-4 pb-2">
          <h3 className="font-bold">检索测试</h3>
        </div>
        <div className="shrink-0 px-4 pb-3 flex flex-col gap-2">
          <input value={q} onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && search()}
            placeholder="输入一个问题，看看会命中哪些案件片段…"
            className="w-full border border-slate-300 rounded px-3 py-2 text-sm" />
          <button onClick={search} disabled={searching || !q.trim()}
            className="flex items-center justify-center gap-1 bg-slate-700 hover:bg-slate-800 text-white px-4 py-2 rounded text-sm disabled:opacity-50">
            <Search className={`w-4 h-4 ${searching ? 'animate-pulse' : ''}`} /> 检索
          </button>
        </div>
        <div className="flex-1 min-h-0 px-4 pb-4 xl:overflow-y-auto">
        {results.length === 0 ? (
          <div className="text-xs text-slate-400 leading-relaxed">
            索引完成后，可在这里验证召回效果；检索结果不会发送给模型。
          </div>
        ) : (
          <div className="space-y-2 pr-1">
            {results.map((c: any) => (
              <div key={c.chunkId} className="border rounded p-3 bg-slate-50">
                <div className="text-xs font-medium text-slate-700">
                  {c.title}{c.page ? ` · 第${c.page}页` : ''}{c.heading ? ` · ${c.heading}` : ''}
                </div>
                <div className="text-[11px] text-slate-400 mt-0.5">
                  向量 {(c.vectorScore * 100).toFixed(0)}% · 关键词 {c.keywordScore}
                </div>
                <p className="text-xs text-slate-600 mt-1 line-clamp-4 whitespace-pre-wrap">{c.text}</p>
              </div>
            ))}
          </div>
        )}
        </div>
      </div>
    </div>
  );
}
