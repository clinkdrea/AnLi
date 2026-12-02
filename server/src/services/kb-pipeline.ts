// 知识库入库流水线：发现文件 → 判断是否需要解析 → 自动创建 OCR 任务 → 完成后进入索引
// 参考 RAGFlow 的文档处理交互：上传后统一解析，用户只看状态，不需要跳转到 OCR 页面
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { db } from '../db/schema.js';
import { config } from '../config.js';
import { caseDir } from './settings.js';
import { startJob, cancelJobs } from './ocr-scheduler.js';
import {
  enqueueFileIndex, enqueueNoteIndex, isSupportedFile, enableKbForCase, KB_OCR_ENGINES,
} from './kb-ingest.js';

export type ParseState = 'text' | 'ocr_done' | 'queued' | 'running' | 'failed' | 'deferred';

export interface ParseResult {
  state: ParseState;
  jobId?: number;
  message?: string;
  created?: boolean; // 本次是否为新建 OCR 任务
}

const NO_PARSE_EXTS = new Set(['.txt', '.md', '.markdown', '.csv', '.json', '.log', '.docx']);
const IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.gif', '.bmp', '.tiff', '.tif', '.heic', '.webp']);
const VALID_ENGINES = new Set(KB_OCR_ENGINES);

let _pyCache: string | null = null;
function findPython(): string {
  if (_pyCache) return _pyCache;
  const candidates = ['/opt/homebrew/bin/python3.11', 'python3.11', 'python3', 'python'];
  // 只做存在性判断，真正不可用时由子进程报错
  for (const c of candidates) {
    if (c.includes('/') && !fs.existsSync(c)) continue;
    _pyCache = c;
    return c;
  }
  _pyCache = 'python3';
  return _pyCache;
}

function runPython(code: string, args: string[], timeout = 60_000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(findPython(), ['-c', code, ...args], {
      timeout,
      maxBuffer: 20 * 1024 * 1024,
      encoding: 'utf8',
    }, (err, stdout) => {
      if (err) reject(err);
      else resolve(String(stdout || ''));
    });
  });
}

const PDF_PAGES_PY = 'import sys,fitz\nd=fitz.open(sys.argv[1]); print(len(d)); d.close()';
const PDF_TEXT_LEN_PY = 'import sys,fitz\nd=fitz.open(sys.argv[1]); t="".join(p.get_text() for p in d); d.close(); print(len(t))';

async function countPdfPages(filePath: string): Promise<number> {
  try {
    const out = await runPython(PDF_PAGES_PY, [filePath]);
    return parseInt(out.trim(), 10) || 1;
  } catch {
    return 1;
  }
}

// PDF 有文字层时直接索引，不必跑 OCR；扫描件才走 OCR
async function pdfTextLength(filePath: string): Promise<number> {
  try {
    const out = await runPython(PDF_TEXT_LEN_PY, [filePath]);
    return parseInt(out.trim(), 10) || 0;
  } catch {
    return 0;
  }
}

function latestJob(fileId: number): any {
  return db.prepare(
    'SELECT id, status, error_msg FROM ocr_jobs WHERE file_id = ? ORDER BY id DESC LIMIT 1'
  ).get(fileId);
}

async function createOcrJob(
  file: any, absPath: string, userId?: number, engineOverride?: string, prompt?: string,
): Promise<number> {
  const ext = path.extname(file.file_name || '').toLowerCase();
  const totalPages = ext === '.pdf' ? await countPdfPages(absPath) : 1;
  const engine = engineOverride && VALID_ENGINES.has(engineOverride)
    ? engineOverride
    : (VALID_ENGINES.has(config.KB_OCR_ENGINE) ? config.KB_OCR_ENGINE : 'rapidocr');

  const info = db.prepare(
    `INSERT INTO ocr_jobs
       (case_id, file_id, file_path, file_name, file_size, total_pages, engine, ocr_format, compress_preset, prompt, created_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'markdown', NULL, ?, ?)`
  ).run(
    file.case_id, file.id, absPath, file.file_name, file.size || fs.statSync(absPath).size,
    totalPages, engine, prompt || null, userId ?? null,
  );
  return Number(info.lastInsertRowid);
}

// 判断单个文件如何进入知识库，必要时自动创建并启动 OCR 任务
export async function ensureFileParse(
  fileId: number,
  opts: { userId?: number; retryFailed?: boolean; newJobBudget?: number; forceReparse?: boolean; engine?: string; prompt?: string } = {},
): Promise<ParseResult> {
  const file = db.prepare(
    `SELECT fr.*, c.folder_path FROM file_records fr
     JOIN cases c ON c.id = fr.case_id WHERE fr.id = ?`
  ).get(fileId) as any;
  if (!file) return { state: 'failed', message: '文件记录不存在' };

  const ext = path.extname(file.file_name || '').toLowerCase();
  const absPath = path.join(caseDir(file.folder_path), file.rel_path);
  if (!fs.existsSync(absPath)) return { state: 'failed', message: '源文件不在磁盘上' };

  // 纯文本与 docx 由 Node/Python 直接抽取，不需要 OCR
  if (NO_PARSE_EXTS.has(ext)) return { state: 'text' };

  const ocr = db.prepare('SELECT ocr_status FROM file_ocr_text WHERE file_id = ?').get(fileId) as any;
  if (!opts.forceReparse && ocr?.ocr_status === 'done') return { state: 'ocr_done' };

  // PDF 先探测文字层，避免对电子版 PDF 做不必要的 OCR；强制重解析时跳过该捷径
  if (!opts.forceReparse && ext === '.pdf') {
    const len = await pdfTextLength(absPath);
    if (len >= 100) return { state: 'text' };
  }

  const job = latestJob(fileId);
  if (job) {
    if (job.status === 'processing' || job.status === 'running') {
      return { state: 'running', jobId: job.id };
    }
    if (job.status === 'pending' || job.status === 'paused') {
      startJob(job.id).catch(() => {});
      return { state: 'queued', jobId: job.id };
    }
    // 强制重解析时忽略已完成任务，继续创建新任务
    if (!opts.forceReparse) {
      if (job.status === 'done') return { state: 'ocr_done', jobId: job.id };
      // failed / canceled：默认交给用户显式重试，避免每次入库都重复创建任务
      if (!opts.retryFailed) {
        return { state: 'failed', jobId: job.id, message: job.error_msg || '解析失败' };
      }
    }
  }

  // 单次入库预算用完：只标记待分批，不继续堆 OCR 任务
  if (opts.newJobBudget !== undefined && opts.newJobBudget <= 0) {
    return { state: 'deferred', message: '超过单次解析上限，请再次点击一键入库分批处理' };
  }

  const jobId = await createOcrJob(file, absPath, opts.userId, opts.engine, opts.prompt);
  startJob(jobId).catch(() => {});
  return { state: 'queued', jobId, created: true };
}

function applyParseState(caseId: number, fileId: number, r: ParseResult) {
  const sourceId = String(fileId);
  if (r.jobId) {
    db.prepare(
      `UPDATE kb_docs SET parse_job_id = ?
       WHERE case_id = ? AND source_type = 'file' AND source_id = ?`
    ).run(r.jobId, caseId, sourceId);
  }

  if (r.state === 'queued' || r.state === 'running') {
    // 解析期间不让索引 worker 反复尝试
    db.prepare(
      `UPDATE kb_docs
       SET status = 'skipped', error = '等待自动解析完成', content_hash = '', updated_at = datetime('now')
       WHERE case_id = ? AND source_type = 'file' AND source_id = ?`
    ).run(caseId, sourceId);
    return;
  }

  if (r.state === 'deferred') {
    db.prepare(
      `UPDATE kb_docs
       SET status = 'skipped', error = ?, content_hash = '', updated_at = datetime('now')
       WHERE case_id = ? AND source_type = 'file' AND source_id = ?`
    ).run(r.message || '超过单次解析上限', caseId, sourceId);
    return;
  }

  if (r.state === 'failed') {
    db.prepare(
      `UPDATE kb_docs
       SET status = 'failed', error = ?, updated_at = datetime('now')
       WHERE case_id = ? AND source_type = 'file' AND source_id = ?`
    ).run((r.message || '解析失败').slice(0, 500), caseId, sourceId);
    return;
  }

  // text / ocr_done：进入索引队列
  db.prepare(
    `UPDATE kb_docs
     SET status = 'pending', error = NULL, content_hash = '', updated_at = datetime('now')
     WHERE case_id = ? AND source_type = 'file' AND source_id = ?`
  ).run(caseId, sourceId);
}

export interface IngestStats {
  files: number;
  parseQueued: number;
  parseRunning: number;
  parseFailed: number;
  parseDeferred: number;
  textReady: number;
  backlog: number;
  maxAutoParse: number;
}

// 自动加载：发现案件文书资料与案情记录，自动解析需要 OCR 的文件，再交给索引 worker
export async function syncCaseForIngest(caseId: number, userId?: number): Promise<IngestStats> {
  const maxAutoParse = Math.max(1, config.KB_MAX_AUTO_PARSE);
  const caseRow = db.prepare('SELECT kb_paused FROM cases WHERE id = ?').get(caseId) as any;
  if (caseRow?.kb_paused) {
    return {
      files: 0, parseQueued: 0, parseRunning: 0, parseFailed: 0,
      parseDeferred: 0, textReady: 0, backlog: 0, maxAutoParse,
    };
  }

  // 进入知识库即启用；之后新文件/OCR 结果自动同步
  enableKbForCase(caseId);

  // 清理已删除来源留下的孤儿文档；手动文本不再进入知识库
  db.prepare(
    `DELETE FROM kb_docs
     WHERE case_id = ? AND source_type = 'file'
       AND NOT EXISTS (SELECT 1 FROM file_records f WHERE f.id = CAST(kb_docs.source_id AS INTEGER))`
  ).run(caseId);
  db.prepare(
    `DELETE FROM kb_docs
     WHERE case_id = ? AND source_type = 'note'
       AND NOT EXISTS (SELECT 1 FROM case_notes n WHERE n.id = CAST(kb_docs.source_id AS INTEGER))`
  ).run(caseId);
  db.prepare("DELETE FROM kb_docs WHERE case_id = ? AND source_type = 'manual'").run(caseId);

  const backlog = (db.prepare(
    "SELECT COUNT(*) AS c FROM ocr_jobs WHERE case_id = ? AND status IN ('pending','processing','paused')"
  ).get(caseId) as any)?.c || 0;
  let budget = Math.max(0, maxAutoParse - Number(backlog));

  const stats: IngestStats = {
    files: 0, parseQueued: 0, parseRunning: 0, parseFailed: 0,
    parseDeferred: 0, textReady: 0, backlog: Number(backlog), maxAutoParse,
  };

  // 小文件优先，先出结果，避免被超大 PDF 堵住
  const files = db.prepare(
    'SELECT id, file_name FROM file_records WHERE case_id = ? ORDER BY COALESCE(size, 0) ASC, id ASC'
  ).all(caseId) as any[];
  for (const f of files) {
    if (!isSupportedFile(f.file_name)) continue;
    // 单个文件异常不能中断整案入库
    try {
      enqueueFileIndex(caseId, f.id, { force: true });
      stats.files++;

      const r = await ensureFileParse(f.id, { userId, newJobBudget: budget });
      if (r.created) budget--;
      applyParseState(caseId, f.id, r);
      if (r.state === 'queued') stats.parseQueued++;
      else if (r.state === 'running') stats.parseRunning++;
      else if (r.state === 'failed') stats.parseFailed++;
      else if (r.state === 'deferred') stats.parseDeferred++;
      else stats.textReady++;
    } catch (e: any) {
      stats.parseFailed++;
      db.prepare(
        `UPDATE kb_docs SET status = 'failed', error = ?, updated_at = datetime('now')
         WHERE case_id = ? AND source_type = 'file' AND source_id = ?`
      ).run(String(e?.message || e).slice(0, 500), caseId, String(f.id));
    }
  }

  // 案情记录也进入知识库，和文书资料一起参与向量检索
  const notes = db.prepare('SELECT id FROM case_notes WHERE case_id = ?').all(caseId) as any[];
  for (const n of notes) enqueueNoteIndex(caseId, n.id, { force: true });

  return stats;
}

// 单文档重新解析：失败/取消的 OCR 任务会新建一个，已完成的文档直接重新索引
export async function retryDocParse(
  caseId: number,
  docId: number,
  userId?: number,
  opts: { forceReparse?: boolean; engine?: string; prompt?: string } = {},
): Promise<ParseResult> {
  const doc = db.prepare('SELECT * FROM kb_docs WHERE id = ? AND case_id = ?').get(docId, caseId) as any;
  if (!doc) throw new Error('文档不存在');

  if (doc.source_type !== 'file') {
    if (opts.forceReparse) throw new Error('只有图片或扫描版 PDF 支持重新解析');
    db.prepare(
      `UPDATE kb_docs SET status = 'pending', content_hash = '', error = NULL, updated_at = datetime('now') WHERE id = ?`
    ).run(docId);
    return { state: 'text' };
  }

  if (opts.forceReparse) {
    const file = db.prepare('SELECT file_name FROM file_records WHERE id = ?').get(Number(doc.source_id)) as any;
    const ext = path.extname(file?.file_name || '').toLowerCase();
    if (!IMAGE_EXTS.has(ext) && ext !== '.pdf') {
      throw new Error('只有图片或扫描版 PDF 支持重新解析');
    }
    const latest = latestJob(Number(doc.source_id));
    if (latest && ['pending', 'processing', 'running', 'paused'].includes(latest.status)) {
      throw new Error('该文档正在解析中，请稍后再试');
    }
    // 旧片段先清空，避免重解析期间继续检索到错误文本
    db.prepare('DELETE FROM kb_chunks WHERE doc_id = ?').run(docId);
    db.prepare("UPDATE kb_docs SET chunk_count = 0 WHERE id = ?").run(docId);
  }

  const r = await ensureFileParse(Number(doc.source_id), {
    userId, retryFailed: true, forceReparse: opts.forceReparse, engine: opts.engine, prompt: opts.prompt,
  });
  applyParseState(caseId, Number(doc.source_id), r);
  return r;
}

// 只停止知识库自动创建的解析任务，不影响 OCR 中心里手动创建的任务
export function cancelCaseParse(caseId: number): { cancelled: number } {
  const jobs = db.prepare(
    `SELECT j.id FROM ocr_jobs j
     JOIN kb_docs d ON d.parse_job_id = j.id
     WHERE d.case_id = ? AND j.status IN ('pending','processing','paused')`
  ).all(caseId) as any[];
  const ids = jobs.map((j) => Number(j.id));
  if (!ids.length) return { cancelled: 0 };

  cancelJobs(ids);
  const placeholders = ids.map(() => '?').join(',');
  db.prepare(
    `UPDATE kb_docs
     SET status = 'skipped', parse_job_id = NULL, error = '已暂停解析，点击开始继续', updated_at = datetime('now')
     WHERE case_id = ? AND parse_job_id IN (${placeholders})`
  ).run(caseId, ...ids);

  return { cancelled: ids.length };
}

const autoSyncRunning = new Set<number>();

// 打开知识库时自动加载：启用案件、补齐尚未进入知识库的文书资料
export function ensureCaseAutoIngest(caseId: number, userId?: number) {
  const row = db.prepare('SELECT kb_enabled, kb_paused FROM cases WHERE id = ?').get(caseId) as any;
  if (!row || row.kb_paused) return;

  const missingFiles = (db.prepare(
    `SELECT COUNT(*) AS c FROM file_records f
     WHERE f.case_id = ?
       AND NOT EXISTS (
         SELECT 1 FROM kb_docs d
         WHERE d.case_id = ? AND d.source_type = 'file' AND d.source_id = CAST(f.id AS TEXT)
       )`
  ).get(caseId, caseId) as any)?.c || 0;

  const missingNotes = (db.prepare(
    `SELECT COUNT(*) AS c FROM case_notes n
     WHERE n.case_id = ?
       AND NOT EXISTS (
         SELECT 1 FROM kb_docs d
         WHERE d.case_id = ? AND d.source_type = 'note' AND d.source_id = CAST(n.id AS TEXT)
       )`
  ).get(caseId, caseId) as any)?.c || 0;

  if (!row.kb_enabled) enableKbForCase(caseId);
  if (!row.kb_enabled || Number(missingFiles) + Number(missingNotes) > 0) {
    if (autoSyncRunning.has(caseId)) return;
    autoSyncRunning.add(caseId);
    syncCaseForIngest(caseId, userId)
      .catch(() => {})
      .finally(() => autoSyncRunning.delete(caseId));
  }
}

export function pauseCaseKb(caseId: number): { cancelled: number } {
  db.prepare('UPDATE cases SET kb_paused = 1 WHERE id = ?').run(caseId);
  return cancelCaseParse(caseId);
}

export function resumeCaseKb(caseId: number, userId?: number) {
  db.prepare('UPDATE cases SET kb_paused = 0, kb_enabled = 1 WHERE id = ?').run(caseId);
  setImmediate(() => { syncCaseForIngest(caseId, userId).catch(() => {}); });
}
