import { useEffect, useState } from 'react';
import {
  Database, RefreshCw, Search, AlertTriangle, CheckCircle2,
  Loader2, Play, Pause, Eye, X,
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
  parse_engine: string | null;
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
  pull?: {
    model: string;
    status: 'pulling' | 'done' | 'error';
    completed: number;
    total: number;
    percent: number;
    statusText?: string;
    error?: string;
  } | null;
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
  file: '文书资料',
  note: '案情记录',
};

const ENGINE_LABELS: Record<string, string> = {
  rapidocr: 'RapidOCR（默认，速度快）',
  docling: 'Docling（版面/表格更好）',
  paddleocr: 'PaddleOCR',
  vision: 'macOS Vision',
  'qwen3-vl': 'Qwen3-VL（聊天/复杂版面）',
};

const RECENT_LIMIT = 300;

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
  const [totalAll, setTotalAll] = useState(0);
  const [parseStats, setParseStats] = useState<Record<string, number>>({});
  const [stats, setStats] = useState<Record<string, number>>({});
  const [totalChunks, setTotalChunks] = useState(0);
  const [paused, setPaused] = useState(false);
  const [kbStatus, setKbStatus] = useState<KbStatus | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [filters, setFilters] = useState({ type: 'all', stage: 'all', q: '' });

  const [q, setQ] = useState('');
  const [results, setResults] = useState<any[]>([]);
  const [searching, setSearching] = useState(false);

  const [detailDoc, setDetailDoc] = useState<KbDoc | null>(null);
  const [detail, setDetail] = useState<any>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState('');
  const [detailTab, setDetailTab] = useState<'text' | 'pages'>('text');
  const [reparseEngine, setReparseEngine] = useState('rapidocr');
  const [reparsePrompt, setReparsePrompt] = useState('');
  const [reparsing, setReparsing] = useState(false);

  const load = async () => {
    setLoading(true);
    try {
      const hasFilter = filters.type !== 'all' || filters.stage !== 'all' || !!filters.q.trim();
      const params = new URLSearchParams({ limit: hasFilter ? '10000' : String(RECENT_LIMIT) });
      if (filters.type !== 'all') params.set('type', filters.type);
      if (filters.stage !== 'all') params.set('stage', filters.stage);
      if (filters.q.trim()) params.set('q', filters.q.trim());

      const [d, s] = await Promise.all([
        api(`/cases/${caseId}/kb/docs?${params.toString()}`),
        api('/ai/kb/status'),
      ]);
      setDocs(d.docs || []);
      setTotalDocs(d.total || 0);
      setTotalAll(d.totalAll || 0);
      setParseStats(d.parseStats || {});
      setStats(d.stats || {});
      setTotalChunks(d.totalChunks || 0);
      setPaused(!!d.paused);
      setKbStatus(s);
      setError('');
    } catch (e: any) {
      setError(e.message || '加载知识库失败');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    const timer = setTimeout(load, 250);
    const interval = setInterval(load, 10000);
    return () => {
      clearTimeout(timer);
      clearInterval(interval);
    };
  }, [caseId, filters.type, filters.stage, filters.q]);

  const pauseKb = async () => {
    setBusy('pause');
    setNotice('');
    try {
      const r = await api(`/cases/${caseId}/kb/pause`, { method: 'POST' });
      setNotice(`已暂停自动加载，取消 ${r.cancelled || 0} 个解析任务。`);
      await load();
    } catch (e: any) {
      setError(e.message || '暂停失败');
    } finally {
      setBusy('');
    }
  };

  const resumeKb = async () => {
    setBusy('resume');
    setNotice('');
    try {
      await api(`/cases/${caseId}/kb/resume`, { method: 'POST' });
      setNotice('已开始，正在自动加载本案「文书资料」…');
      await load();
    } catch (e: any) {
      setError(e.message || '开始失败');
    } finally {
      setBusy('');
    }
  };

  const openDetail = async (d: KbDoc) => {
    setDetailDoc(d);
    setDetail(null);
    setDetailError('');
    setDetailTab('text');
    setDetailLoading(true);
    try {
      const r = await api(`/cases/${caseId}/kb/docs/${d.id}/parse-result`);
      setDetail(r);
      setReparseEngine(r.engines?.includes(r.currentEngine) ? r.currentEngine : 'rapidocr');
      setReparsePrompt(r.job?.prompt || '');
    } catch (e: any) {
      setDetailError(e.message || '加载解析结果失败');
    } finally {
      setDetailLoading(false);
    }
  };

  const reparse = async () => {
    if (!detailDoc) return;
    const label = ENGINE_LABELS[reparseEngine] || reparseEngine;
    if (!confirm(`确认用「${label}」重新解析「${detailDoc.title}」？\n\n旧索引会被清空，解析完成后自动重建。`)) return;
    setReparsing(true);
    try {
      await api(`/cases/${caseId}/kb/docs/${detailDoc.id}/reparse`, {
        method: 'POST',
        body: JSON.stringify({
          engine: reparseEngine,
          prompt: reparseEngine === 'qwen3-vl' ? reparsePrompt.trim() : undefined,
        }),
      });
      setNotice(`已提交重新解析：${detailDoc.title}（${label}）`);
      setDetailDoc(null);
      await load();
    } catch (e: any) {
      alert(e.message || '重新解析失败');
    } finally {
      setReparsing(false);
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
  const docTotal = totalAll;
  const hasFilter = filters.type !== 'all' || filters.stage !== 'all' || !!filters.q.trim();
  const parseWaiting = parseStats.waiting || 0;
  const parseRunning = parseStats.running || 0;
  const parseNone = parseStats.none || 0;
  const parseFailed = parseStats.failed || 0;
  const parseDeferred = parseStats.deferred || 0;

  return (
    <>
    <div className="grid grid-cols-1 xl:grid-cols-[300px_minmax(0,1fr)_360px] gap-4 xl:h-full xl:min-h-0 xl:grid-rows-1">
      {/* 左：状态与操作 */}
      <div className="bg-white rounded shadow flex flex-col xl:h-full xl:min-h-0 xl:overflow-hidden">
        <div className="shrink-0 p-4 pb-2">
          <div className="flex items-center gap-2">
            <Database className="w-5 h-5 text-amber-500" />
            <h3 className="font-bold">案件知识库</h3>
          </div>
          <p className="text-xs text-slate-400 mt-1 leading-relaxed">
            数据来源：案件「文书资料」中的文件，以及「案情记录」中的文本。文件请在「文书资料」Tab 上传和管理，这里负责解析、索引和检索。
          </p>
        </div>

        <div className="flex-1 min-h-0 px-4 pb-4 space-y-3 xl:overflow-y-auto">
        <div className="space-y-2">
          <button onClick={paused ? resumeKb : pauseKb} disabled={!!busy}
            className={`w-full flex items-center justify-center gap-1 text-xs px-3 py-2 rounded disabled:opacity-50 ${
              paused
                ? 'bg-emerald-600 hover:bg-emerald-700 text-white'
                : 'border border-slate-300 text-slate-700 hover:bg-slate-50'
            }`}>
            {busy === 'pause' || busy === 'resume'
              ? <Loader2 className="w-3.5 h-3.5 animate-spin" />
              : paused ? <Play className="w-3.5 h-3.5" /> : <Pause className="w-3.5 h-3.5" />}
            {paused ? '开始解析' : '暂停'}
          </button>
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
              : kbStatus.pull?.status === 'pulling'
                ? <span className="flex items-center gap-1 text-blue-600"><Loader2 className="w-3.5 h-3.5 animate-spin" /> 下载中 {kbStatus.pull.percent}%</span>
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

        <div className={`text-xs rounded px-3 py-2 border ${
          paused
            ? 'text-amber-700 bg-amber-50 border-amber-200'
            : 'text-slate-500 bg-slate-50 border-slate-200'
        }`}>
          {paused
            ? '已暂停自动加载。点击「开始解析」将继续扫描并解析本案「文书资料」。'
            : '已自动加载本案「文书资料」。新上传的文件会自动解析并进入索引。'}
        </div>
        {notice && (
          <div className="text-xs text-emerald-700 bg-emerald-50 border border-emerald-200 rounded px-3 py-2">
            {notice}
          </div>
        )}
        {kbStatus && !embedReady && (
          !kbStatus.online ? (
            <div className="text-xs text-red-600 bg-red-50 border border-red-200 rounded px-3 py-2">
              未连接到本地 Ollama{kbStatus.error ? `（${kbStatus.error}）` : ''}，请先启动 Ollama。
            </div>
          ) : kbStatus.pull?.status === 'pulling' ? (
            <div className="text-xs text-blue-700 bg-blue-50 border border-blue-200 rounded px-3 py-2 space-y-1.5">
              <div className="flex items-center gap-1">
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                正在自动下载嵌入模型「{kbStatus.model}」{kbStatus.pull.percent}%
                {kbStatus.pull.total > 0 && (
                  <span className="text-blue-500/80">
                    （{(kbStatus.pull.completed / 1048576).toFixed(0)} / {(kbStatus.pull.total / 1048576).toFixed(0)} MB）
                  </span>
                )}
              </div>
              <div className="h-1.5 bg-white rounded overflow-hidden">
                <div className="h-full bg-blue-500 transition-all"
                  style={{ width: `${Math.max(2, kbStatus.pull.percent)}%` }} />
              </div>
              <div className="text-[11px] text-blue-600/80">下载完成后会自动继续索引，无需手动操作。</div>
            </div>
          ) : kbStatus.pull?.status === 'error' ? (
            <div className="text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded px-3 py-2">
              自动下载嵌入模型「{kbStatus.model}」失败：{kbStatus.pull.error || '未知错误'}
              <div className="text-[11px] mt-1">
                稍后会自动重试，也可执行
                <code className="mx-1 px-1 bg-white rounded">ollama pull {kbStatus.model}</code>。
              </div>
            </div>
          ) : (
            <div className="text-xs text-blue-700 bg-blue-50 border border-blue-200 rounded px-3 py-2 flex items-center gap-1">
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
              正在准备自动下载嵌入模型「{kbStatus.model}」…
            </div>
          )
        )}
        {error && <div className="text-xs text-red-600">{error}</div>}
        </div>
      </div>

      {/* 中：文档与解析进度 */}
      <div className="bg-white rounded shadow flex flex-col min-w-0 xl:h-full xl:min-h-0 xl:overflow-hidden">
        <div className="shrink-0 p-4 pb-2">
          <div className="flex items-baseline justify-between gap-3">
            <h3 className="font-bold">文档与解析进度</h3>
            <span className="text-[11px] text-slate-400">
              {hasFilter
                ? `筛选结果 ${totalDocs} 条 / 全部 ${totalAll} 条`
                : `共 ${totalAll} 条，当前显示 ${docs.length} 条`}
            </span>
          </div>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <select value={filters.type}
              onChange={(e) => setFilters({ ...filters, type: e.target.value })}
              className="text-xs border border-slate-300 rounded px-2 py-1.5 bg-white">
              <option value="all">全部类型</option>
              <option value="file">文书资料</option>
              <option value="note">案情记录</option>
            </select>
            <select value={filters.stage}
              onChange={(e) => setFilters({ ...filters, stage: e.target.value })}
              className="text-xs border border-slate-300 rounded px-2 py-1.5 bg-white">
              <option value="all">全部状态</option>
              <option value="parse_pending">待解析</option>
              <option value="waiting">排队解析</option>
              <option value="parsing">解析中</option>
              <option value="deferred">待分批</option>
              <option value="parse_failed">解析失败</option>
              <option value="index_pending">待索引</option>
              <option value="indexing">索引中</option>
              <option value="ready">已就绪</option>
              <option value="index_failed">索引失败</option>
            </select>
            <input value={filters.q}
              onChange={(e) => setFilters({ ...filters, q: e.target.value })}
              placeholder="筛选文件名 / 案情记录，支持 *.pdf"
              className="flex-1 min-w-[140px] text-xs border border-slate-300 rounded px-2.5 py-1.5" />
            {hasFilter && (
              <button onClick={() => setFilters({ type: 'all', stage: 'all', q: '' })}
                className="text-xs px-2.5 py-1.5 text-slate-500 hover:text-slate-700 border border-slate-300 rounded">
                清除
              </button>
            )}
          </div>
        </div>

        <div className="flex-1 min-h-0 px-4 pb-4 xl:overflow-y-auto">
        {docs.length === 0 ? (
          <div className="text-sm text-slate-400 py-12 text-center leading-relaxed">
            {hasFilter && totalAll > 0
              ? '没有符合筛选条件的文档，试试调整或清除筛选。'
              : '暂无索引文档。请先在「文书资料」中上传文件或添加案情记录；进入知识库后会自动加载并解析，不需要手动入库。'}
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
                      {d.parse_engine && (
                        <span className="text-[11px] px-1.5 py-0.5 rounded bg-slate-100 text-slate-500">
                          {d.parse_engine}
                        </span>
                      )}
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
                    <button onClick={() => openDetail(d)} title="查看解析结果与工具"
                      className="text-slate-400 hover:text-blue-600 p-1">
                      <Eye className="w-3.5 h-3.5" />
                    </button>
                    <button onClick={() => retry(d.id)} disabled={!!busy || running} title="解析/重新索引"
                      className="text-slate-400 hover:text-amber-600 p-1 disabled:opacity-50">
                      <RefreshCw className={`w-3.5 h-3.5 ${busy === `retry-${d.id}` ? 'animate-spin' : ''}`} />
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

      {detailDoc && (
        <div className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4"
          onClick={() => setDetailDoc(null)}>
          <div className="bg-white rounded-lg shadow-2xl w-full max-w-4xl h-[85vh] flex flex-col overflow-hidden"
            onClick={(e) => e.stopPropagation()}>
            <div className="shrink-0 px-5 py-3 border-b flex items-start justify-between gap-4">
              <div className="min-w-0">
                <h3 className="font-bold text-sm truncate">{detailDoc.title}</h3>
                <div className="text-[11px] text-slate-400 mt-1 flex flex-wrap items-center gap-x-3 gap-y-1">
                  <span>
                    解析工具：
                    <span className="text-slate-600">{detail?.tool || (detailLoading ? '加载中…' : '—')}</span>
                  </span>
                  {detail?.job && (
                    <>
                      <span>任务 #{detail.job.id}</span>
                      <span>状态：{detail.job.status}</span>
                      {detail.job.totalPages ? <span>{detail.job.donePages}/{detail.job.totalPages} 页</span> : null}
                    </>
                  )}
                  <span>文档状态：{docStage(detailDoc).label}</span>
                </div>
              </div>
              <button onClick={() => setDetailDoc(null)} className="text-slate-400 hover:text-slate-700 p-1">
                <X className="w-4 h-4" />
              </button>
            </div>

            {(detail?.error || detail?.job?.error) && (
              <div className="shrink-0 mx-5 mt-3 text-xs text-red-700 bg-red-50 border border-red-200 rounded px-3 py-2">
                {detail.error || detail.job.error}
              </div>
            )}

            {detail?.canReparse && (
              <div className="shrink-0 px-5 py-2.5 border-b bg-amber-50/60 flex flex-wrap items-center gap-2">
                <span className="text-xs font-medium text-slate-700">重新解析</span>
                <select value={reparseEngine}
                  onChange={(e) => setReparseEngine(e.target.value)}
                  className="text-xs border border-slate-300 rounded px-2 py-1.5 bg-white">
                  {(detail.engines || []).map((e: string) => (
                    <option key={e} value={e}>{ENGINE_LABELS[e] || e}</option>
                  ))}
                </select>
                <button onClick={reparse}
                  disabled={reparsing || (!!detail.job && ['pending', 'processing', 'running', 'paused'].includes(detail.job.status))}
                  className="text-xs px-3 py-1.5 bg-amber-600 text-white rounded hover:bg-amber-700 disabled:opacity-50">
                  {reparsing ? '提交中…' : '开始重新解析'}
                </button>
                <span className="text-[11px] text-slate-500">
                  {detail.job && ['pending', 'processing', 'running', 'paused'].includes(detail.job.status)
                    ? '当前任务正在解析，完成或停止后才能重新解析'
                    : '会清空旧索引，重新 OCR 并自动重建'}
                </span>
                {reparseEngine === 'qwen3-vl' && (
                  <textarea
                    value={reparsePrompt}
                    onChange={(e) => setReparsePrompt(e.target.value)}
                    rows={2}
                    maxLength={2000}
                    placeholder="可选：告诉 AI 这份文档大概是什么，例如「这是微信聊天记录，请保留时间、发送人和转账信息」「这是身份证正面」…"
                    className="w-full mt-1 text-xs border border-slate-300 rounded px-2 py-1.5 bg-white resize-y"
                  />
                )}
              </div>
            )}

            <div className="shrink-0 px-5 pt-2 border-b flex gap-1">
              <button onClick={() => setDetailTab('text')}
                className={`text-xs px-3 py-2 border-b-2 ${detailTab === 'text' ? 'border-amber-500 text-amber-600 font-medium' : 'border-transparent text-slate-500'}`}>
                解析结果
              </button>
              <button onClick={() => setDetailTab('pages')}
                className={`text-xs px-3 py-2 border-b-2 ${detailTab === 'pages' ? 'border-amber-500 text-amber-600 font-medium' : 'border-transparent text-slate-500'}`}>
                分页日志 {detail?.pages?.length ? `(${detail.pages.length})` : ''}
              </button>
            </div>

            <div className="flex-1 min-h-0 overflow-y-auto p-5">
              {detailLoading ? (
                <div className="flex items-center gap-2 text-sm text-slate-400">
                  <Loader2 className="w-4 h-4 animate-spin" /> 正在读取解析结果…
                </div>
              ) : detailError ? (
                <div className="text-sm text-red-600">{detailError}</div>
              ) : detailTab === 'text' ? (
                <>
                  {detail?.truncated && (
                    <div className="text-[11px] text-amber-600 mb-2">文本较长，仅显示前 200,000 字。</div>
                  )}
                  <pre className="whitespace-pre-wrap break-words font-sans text-sm text-slate-700 leading-6">
                    {detail?.text || '（暂无解析文本）'}
                  </pre>
                </>
              ) : (
                <div className="space-y-2">
                  {(detail?.pages || []).length === 0 ? (
                    <div className="text-sm text-slate-400">
                      该文档没有 OCR 分页记录（电子版或文本类文件直接抽取）。
                    </div>
                  ) : (detail.pages as any[]).map((p) => (
                    <div key={p.page} className="border rounded p-2.5">
                      <div className="flex items-center gap-2 text-xs">
                        <span className="font-medium text-slate-700">第 {p.page} 页</span>
                        <span className={`px-1.5 py-0.5 rounded ${
                          p.status === 'done'
                            ? 'bg-emerald-100 text-emerald-700'
                            : p.status === 'failed'
                              ? 'bg-red-100 text-red-700'
                              : 'bg-slate-100 text-slate-500'
                        }`}>{p.status}</span>
                      </div>
                      {p.error && <div className="text-[11px] text-red-600 mt-1">{p.error}</div>}
                      {p.preview && (
                        <pre className="text-[11px] text-slate-600 mt-1 whitespace-pre-wrap break-words font-sans">
                          {p.preview}
                        </pre>
                      )}
                    </div>
                  ))}
                  {detail?.pagesTruncated && (
                    <div className="text-[11px] text-amber-600">仅显示前 500 页。</div>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </>
  );
}
