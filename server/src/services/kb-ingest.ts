// 案件知识库索引：文本抽取 → 切块 → 嵌入 → 写入 kb_chunks
// 不引入外部服务，复用本地 ollama 与现有 OCR 结果
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { db } from '../db/schema.js';
import { config } from '../config.js';
import { caseDir } from './settings.js';
import { embedBatch, isEmbeddingModelPulling } from './embeddings.js';

export interface KbSection {
  heading: string;
  page: number | null;
  text: string;
}

export interface KbChunk {
  heading: string;
  page: number | null;
  text: string;
}

const TEXT_EXTS = new Set(['.txt', '.md', '.markdown', '.csv', '.json', '.log']);
const IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.gif', '.bmp', '.tiff', '.tif', '.heic', '.webp']);
const SUPPORTED_EXTS = new Set([
  ...TEXT_EXTS, ...IMAGE_EXTS, '.pdf', '.docx',
]);

// 标题识别：Markdown 标题、第X章/节/条、一、、（一）、1.
const HEADING_RE = /^(?:#{1,6}\s+|第[一二三四五六七八九十百零〇0-9]+[章节条]|[一二三四五六七八九十]+、|（[一二三四五六七八九十]+）|\d{1,2}[.、]\s*)/;

function sha256(s: string): string {
  return crypto.createHash('sha256').update(s).digest('hex');
}

function run(cmd: string, args: string[], timeout = 60_000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout, maxBuffer: 50 * 1024 * 1024, encoding: 'utf8' }, (err, stdout) => {
      if (err) reject(err);
      else resolve(String(stdout || ''));
    });
  });
}

export function hasReadyKb(caseId: number): boolean {
  return !!db.prepare("SELECT 1 FROM kb_docs WHERE case_id = ? AND status = 'ready' LIMIT 1").get(caseId);
}

// 只有用户显式启用过知识库的案件，才自动同步新上传文件/OCR 结果，避免全库自动索引
export function isKbEnabledForCase(caseId: number): boolean {
  const row = db.prepare('SELECT kb_enabled FROM cases WHERE id = ?').get(caseId) as any;
  return !!row?.kb_enabled;
}

export function enableKbForCase(caseId: number) {
  db.prepare('UPDATE cases SET kb_enabled = 1 WHERE id = ?').run(caseId);
}

export function isKbPaused(caseId: number): boolean {
  const row = db.prepare('SELECT kb_paused FROM cases WHERE id = ?').get(caseId) as any;
  return !!row?.kb_paused;
}

export function isSupportedFile(fileName: string): boolean {
  return SUPPORTED_EXTS.has(path.extname(fileName).toLowerCase());
}

// 按标题把正文拆成章节；PDF 等按页传入时 page 有意义
export const KB_OCR_ENGINES = ['rapidocr', 'docling', 'paddleocr', 'vision', 'qwen3-vl'];

export function splitSections(text: string, page: number | null): KbSection[] {
  const normalized = String(text || '').replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  const sections: KbSection[] = [];
  let heading = '';
  let buf: string[] = [];

  const flush = () => {
    const body = buf.join('\n').trim();
    if (body) sections.push({ heading, page, text: body });
    buf = [];
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      if (buf.length) buf.push('');
      continue;
    }
    if (HEADING_RE.test(trimmed) && trimmed.length <= 60) {
      flush();
      heading = trimmed.replace(/^#{1,6}\s*/, '').trim();
      continue;
    }
    buf.push(line);
  }
  flush();

  if (!sections.length && normalized.trim()) {
    sections.push({ heading: '', page, text: normalized.trim() });
  }
  return sections;
}

// 章节内滑窗切块；优先在段落/句号处断开，避免从句子中间切断
export function chunkSections(
  sections: KbSection[],
  size = config.KB_CHUNK_SIZE,
  overlap = config.KB_CHUNK_OVERLAP,
): KbChunk[] {
  const out: KbChunk[] = [];
  const step = Math.max(50, size - overlap);

  for (const section of sections) {
    const body = section.text.trim();
    if (!body) continue;
    const prefix = section.heading ? `【${section.heading}】\n` : '';

    if (body.length <= size) {
      out.push({ heading: section.heading, page: section.page, text: prefix + body });
      continue;
    }

    for (let start = 0; start < body.length; start += step) {
      let end = Math.min(body.length, start + size);
      if (end < body.length) {
        const best = Math.max(
          body.lastIndexOf('\n', end),
          body.lastIndexOf('。', end),
          body.lastIndexOf('；', end),
          body.lastIndexOf('！', end),
          body.lastIndexOf('？', end),
        );
        // 至少保留 60% 的内容，避免切得过碎
        if (best > start + Math.floor(size * 0.6)) end = best + 1;
      }
      const piece = body.slice(start, end).trim();
      if (piece.length >= 20 || out.length === 0) {
        out.push({ heading: section.heading, page: section.page, text: prefix + piece });
      }
      if (end >= body.length) break;
      start = Math.max(start + 1, end - overlap);
    }
  }
  return out;
}

function toBlob(vec: Float32Array): Uint8Array {
  return new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength).slice();
}

function findPython(): string {
  if (process.env.PYTHON_BIN) return process.env.PYTHON_BIN;
  const brew = '/opt/homebrew/bin/python3.11';
  if (fs.existsSync(brew)) return brew;
  return 'python3.11';
}

const DOCX_PY = [
  'import sys',
  'from docx import Document',
  'doc = Document(sys.argv[1])',
  'for p in doc.paragraphs:',
  '    if p.text.strip(): print(p.text)',
  'for t in doc.tables:',
  '    for row in t.rows:',
  '        print("\\t".join(c.text.strip() for c in row.cells))',
].join('\n');

// 文字层 PDF 的兜底抽取（与 kb-pipeline 的探测保持一致）
const PDF_TEXT_PY = [
  'import sys, fitz',
  'd = fitz.open(sys.argv[1])',
  'for p in d:',
  '    print(p.get_text())',
  'd.close()',
].join('\n');

interface LoadedSource {
  title: string;
  sections: KbSection[];
}

async function loadFileSource(sourceId: string, fallbackTitle: string): Promise<LoadedSource> {
  const fileId = Number(sourceId);
  const file = db.prepare('SELECT * FROM file_records WHERE id = ?').get(fileId) as any;
  if (!file) throw new Error('源文件不存在或已删除');

  const title = file.file_name || fallbackTitle;
  const ext = path.extname(file.file_name || '').toLowerCase();
  const caseRow = db.prepare('SELECT folder_path FROM cases WHERE id = ?').get(file.case_id) as any;
  if (!caseRow) throw new Error('案件不存在');
  const fullPath = path.join(caseDir(caseRow.folder_path), file.rel_path);

  if (TEXT_EXTS.has(ext)) {
    if (!fs.existsSync(fullPath)) throw new Error('源文件已丢失');
    const text = await fs.promises.readFile(fullPath, 'utf8');
    return { title, sections: splitSections(text, null) };
  }

  if (IMAGE_EXTS.has(ext)) {
    const ocr = db.prepare('SELECT ocr_status, ocr_text FROM file_ocr_text WHERE file_id = ?').get(fileId) as any;
    if (ocr?.ocr_status === 'done' && ocr.ocr_text) {
      return { title, sections: splitSections(ocr.ocr_text, 1) };
    }
    throw new Error('图片尚未完成 OCR，请先在「文书资料」中识别');
  }

  if (ext === '.pdf') {
    // 优先用 OCR 中心的分页结果，引用可精确到页
    const job = db.prepare(
      "SELECT id FROM ocr_jobs WHERE file_id = ? AND status = 'done' AND merged_text IS NOT NULL ORDER BY id DESC LIMIT 1"
    ).get(fileId) as any;
    if (job) {
      const pages = db.prepare(
        "SELECT page_num, text FROM ocr_pages WHERE job_id = ? AND status = 'done' ORDER BY page_num"
      ).all(job.id) as { page_num: number; text: string }[];
      if (pages.length) {
        const sections: KbSection[] = [];
        for (const p of pages) {
          if (!p.text?.trim()) continue;
          sections.push(...splitSections(p.text, p.page_num));
        }
        if (sections.length) return { title, sections };
      }
      const jobText = db.prepare('SELECT merged_text FROM ocr_jobs WHERE id = ?').get(job.id) as any;
      if (jobText?.merged_text) return { title, sections: splitSections(jobText.merged_text, null) };
    }

    const ocr = db.prepare('SELECT ocr_status, ocr_text FROM file_ocr_text WHERE file_id = ?').get(fileId) as any;
    if (ocr?.ocr_status === 'done' && ocr.ocr_text) {
      return { title, sections: splitSections(ocr.ocr_text, null) };
    }

    // 没有 OCR 时先尝试 pdftotext，再用 PyMuPDF 兜底；都没有文字才要求 OCR
    if (fs.existsSync(fullPath)) {
      try {
        const text = await run('pdftotext', ['-layout', fullPath, '-'], 120_000);
        if (text.trim()) return { title, sections: splitSections(text, null) };
      } catch {
        // 忽略，继续用 PyMuPDF
      }
      try {
        const text = await run(findPython(), ['-c', PDF_TEXT_PY, fullPath], 120_000);
        if (text.trim()) return { title, sections: splitSections(text, null) };
      } catch {
        // 忽略，走统一提示
      }
    }
    throw new Error('PDF 尚未完成 OCR，请在「知识库」中点击一键入库自动解析');
  }

  if (ext === '.docx') {
    if (!fs.existsSync(fullPath)) throw new Error('源文件已丢失');
    try {
      if (process.platform === 'darwin') {
        const text = await run('textutil', ['-convert', 'txt', '-stdout', fullPath]);
        if (text.trim()) return { title, sections: splitSections(text, null) };
      }
    } catch {
      // textutil 失败时回退 python-docx
    }
    try {
      const text = await run(findPython(), ['-c', DOCX_PY, fullPath]);
      return { title, sections: splitSections(text, null) };
    } catch (e: any) {
      throw new Error(`docx 解析失败：${e?.message || e}。请确认已安装 python-docx，或先在 OCR 中心转为文本`);
    }
  }

  throw new Error(`暂不支持的文件类型：${ext || '未知'}`);
}

async function loadSource(doc: any): Promise<LoadedSource> {
  if (doc.source_type === 'manual') {
    return { title: doc.title, sections: splitSections(doc.raw_text || '', null) };
  }
  if (doc.source_type === 'note') {
    const note = db.prepare('SELECT content FROM case_notes WHERE id = ?').get(Number(doc.source_id)) as any;
    if (!note) throw new Error('案情记录不存在或已删除');
    return { title: doc.title, sections: splitSections(note.content, null) };
  }
  return loadFileSource(String(doc.source_id), doc.title);
}

// 处理单个文档：失败只更新状态，不抛出，避免中断队列
async function processDoc(docId: number) {
  const doc = db.prepare('SELECT * FROM kb_docs WHERE id = ?').get(docId) as any;
  if (!doc) return;
  db.prepare("UPDATE kb_docs SET status = 'indexing', error = NULL, updated_at = datetime('now') WHERE id = ?").run(docId);

  try {
    const source = await loadSource(doc);
    const plain = source.sections.map((s) => s.text).join('\n');
    if (!plain.trim()) throw new Error('未抽取到可用文本');

    const hash = sha256([
      source.title, plain, config.EMBED_MODEL,
      String(config.KB_CHUNK_SIZE), String(config.KB_CHUNK_OVERLAP),
    ].join('|'));

    const sameModel = doc.model === config.EMBED_MODEL && (!config.EMBED_DIM || doc.dim === config.EMBED_DIM);
    if (hash === doc.content_hash && sameModel) {
      const count = (db.prepare('SELECT COUNT(*) c FROM kb_chunks WHERE doc_id = ?').get(docId) as any)?.c || 0;
      if (count > 0) {
        db.prepare(
          "UPDATE kb_docs SET status = 'ready', chunk_count = ?, error = NULL, updated_at = datetime('now') WHERE id = ?"
        ).run(count, docId);
        return;
      }
    }

    const chunks = chunkSections(source.sections);
    if (!chunks.length) throw new Error('切块结果为空');

    const vectors = await embedBatch(chunks.map((c) => c.text));
    if (vectors.length !== chunks.length) throw new Error('嵌入结果数量与切片数量不一致');
    const dim = vectors[0].length;

    db.exec('BEGIN');
    try {
      db.prepare('DELETE FROM kb_chunks WHERE doc_id = ?').run(docId);
      const insert = db.prepare(
        `INSERT INTO kb_chunks (doc_id, case_id, chunk_index, heading, page, text, embedding, dim, model)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );
      chunks.forEach((c, i) => {
        insert.run(
          docId, doc.case_id, i,
          c.heading || null, c.page,
          c.text, toBlob(vectors[i]), dim, config.EMBED_MODEL,
        );
      });
      db.prepare(
        `UPDATE kb_docs
         SET status = 'ready', content_hash = ?, chunk_count = ?, model = ?, dim = ?,
             error = NULL, raw_text = NULL, updated_at = datetime('now')
         WHERE id = ?`
      ).run(hash, chunks.length, config.EMBED_MODEL, dim, docId);
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  } catch (e: any) {
    const msg = String(e?.message || e);
    // 等待 OCR 的文件先跳过；OCR 完成后会自动重新入队，避免每轮重复失败
    const status = /尚未.*OCR|OCR.*未完成/.test(msg) ? 'skipped' : 'failed';
    db.prepare(
      'UPDATE kb_docs SET status = ?, error = ?, updated_at = datetime(\'now\') WHERE id = ?'
    ).run(status, msg.slice(0, 500), docId);
  }
}

// ---------------- 解析结果查看 ----------------

const TEXT_PREVIEW_LIMIT = 200_000;
const PAGE_PREVIEW_LIMIT = 500;

function toolLabelForFile(fileName: string): string {
  const ext = path.extname(fileName || '').toLowerCase();
  if (ext === '.docx') return 'docx 抽取（textutil / python-docx）';
  if (ext === '.pdf') return 'PDF 文字层（PyMuPDF / pdftotext）';
  if (TEXT_EXTS.has(ext)) return '纯文本读取';
  return '文件文本抽取';
}

// 供前端查看解析结果：文本、使用的解析工具、OCR 分页日志
export async function getDocParseDetail(caseId: number, docId: number) {
  const doc = db.prepare('SELECT * FROM kb_docs WHERE id = ? AND case_id = ?').get(docId, caseId) as any;
  if (!doc) return null;

  if (doc.source_type === 'note') {
    const note = db.prepare('SELECT content FROM case_notes WHERE id = ?').get(Number(doc.source_id)) as any;
    return {
      tool: '案情记录',
      text: note?.content || doc.raw_text || '', truncated: false,
      job: null, pages: [], pagesTruncated: false,
      fileKind: 'note', canReparse: false, currentEngine: null, engines: [],
    };
  }
  if (doc.source_type !== 'file') {
    return {
      tool: '手动文本',
      text: doc.raw_text || '', truncated: false,
      job: null, pages: [], pagesTruncated: false,
      fileKind: 'manual', canReparse: false, currentEngine: null, engines: [],
    };
  }

  const fileId = Number(doc.source_id);
  const file = db.prepare('SELECT file_name FROM file_records WHERE id = ?').get(fileId) as any;
  const ext = path.extname(file?.file_name || '').toLowerCase();
  const isImage = IMAGE_EXTS.has(ext);
  const isPdf = ext === '.pdf';
  const fileKind = isImage ? 'image' : isPdf ? 'pdf' : ext === '.docx' ? 'docx' : 'text';
  const ocrRow = db.prepare('SELECT ocr_status FROM file_ocr_text WHERE file_id = ?').get(fileId) as any;
  const hasOcrText = ocrRow?.ocr_status === 'done';
  // 已就绪文档优先展示成功任务；失败的文档展示最近一次尝试，便于定位问题
  const doneJob = doc.status === 'ready'
    ? db.prepare(
      "SELECT * FROM ocr_jobs WHERE file_id = ? AND status = 'done' AND merged_text IS NOT NULL ORDER BY id DESC LIMIT 1"
    ).get(fileId)
    : null;
  const job = (doneJob
    || (doc.parse_job_id
      ? db.prepare('SELECT * FROM ocr_jobs WHERE id = ?').get(doc.parse_job_id)
      : db.prepare('SELECT * FROM ocr_jobs WHERE file_id = ? ORDER BY id DESC LIMIT 1').get(fileId))) as any;

  const canReparse = isImage || (isPdf && (!!job || hasOcrText));
  const currentEngine = job?.engine || (isImage || isPdf ? config.KB_OCR_ENGINE : null);
  const meta = {
    fileKind, canReparse, currentEngine,
    engines: canReparse ? KB_OCR_ENGINES : [],
  };

  if (job) {
    const pages = db.prepare(
      'SELECT page_num, status, text, error_msg FROM ocr_pages WHERE job_id = ? ORDER BY page_num'
    ).all(job.id) as any[];
    let text = job.merged_text
      || pages.map((p) => p.text).filter(Boolean).join('\n\n')
      || '';
    const truncated = text.length > TEXT_PREVIEW_LIMIT;
    if (truncated) text = text.slice(0, TEXT_PREVIEW_LIMIT);

    const toolLabels: Record<string, string> = {
      rapidocr: 'RapidOCR',
      docling: 'Docling',
      paddleocr: 'PaddleOCR',
      vision: 'macOS Vision',
      'qwen3-vl': 'Qwen3-VL',
    };
    return {
      tool: toolLabels[job.engine] || job.engine || 'OCR',
      text, truncated,
      job: {
        id: job.id, status: job.status, engine: job.engine,
        totalPages: job.total_pages, donePages: job.done_pages, failedPages: job.failed_pages,
        error: job.error_msg, createdAt: job.created_at,
        startedAt: job.started_at, finishedAt: job.finished_at,
        prompt: job.prompt || null,
      },
      pages: pages.slice(0, PAGE_PREVIEW_LIMIT).map((p) => ({
        page: p.page_num, status: p.status, error: p.error_msg,
        preview: String(p.text || '').slice(0, 300),
      })),
      pagesTruncated: pages.length > PAGE_PREVIEW_LIMIT,
      ...meta,
    };
  }

  try {
    const src = await loadFileSource(doc.source_id, doc.title);
    let text = src.sections.map((s) => s.text).join('\n\n');
    const truncated = text.length > TEXT_PREVIEW_LIMIT;
    if (truncated) text = text.slice(0, TEXT_PREVIEW_LIMIT);
    return {
      tool: toolLabelForFile(file?.file_name || doc.title),
      text, truncated, job: null, pages: [], pagesTruncated: false,
      ...meta,
    };
  } catch (e: any) {
    return {
      tool: toolLabelForFile(file?.file_name || doc.title),
      text: '', truncated: false, error: e?.message || '无法读取解析文本',
      job: null, pages: [], pagesTruncated: false,
      ...meta,
    };
  }
}

// ---------------- 入队 / 清理 ----------------

export function enqueueFileIndex(caseId: number, fileId: number, opts: { force?: boolean } = {}) {
  if (!opts.force && (!isKbEnabledForCase(caseId) || isKbPaused(caseId))) return;
  const file = db.prepare('SELECT file_name FROM file_records WHERE id = ?').get(fileId) as any;
  if (!file) return;
  if (!isSupportedFile(file.file_name)) return;
  db.prepare(
    `INSERT INTO kb_docs (case_id, source_type, source_id, title, status)
     VALUES (?, 'file', ?, ?, 'pending')
     ON CONFLICT(case_id, source_type, source_id) DO UPDATE SET
       title = excluded.title, status = 'pending', error = NULL, updated_at = datetime('now')`
  ).run(caseId, String(fileId), file.file_name);
}

export function renameFileDoc(caseId: number, fileId: number, title: string) {
  db.prepare(
    `UPDATE kb_docs SET title = ?, updated_at = datetime('now')
     WHERE case_id = ? AND source_type = 'file' AND source_id = ?`
  ).run(title, caseId, String(fileId));
}

export function enqueueNoteIndex(caseId: number, noteId: number, opts: { force?: boolean } = {}) {
  if (!opts.force && (!isKbEnabledForCase(caseId) || isKbPaused(caseId))) return;
  const note = db.prepare('SELECT content FROM case_notes WHERE id = ?').get(noteId) as any;
  if (!note) return;
  const preview = String(note.content || '').replace(/\s+/g, ' ').trim();
  const title = preview
    ? `案情记录：${preview.slice(0, 40)}${preview.length > 40 ? '…' : ''}`
    : `案情记录 #${noteId}`;
  db.prepare(
    `INSERT INTO kb_docs (case_id, source_type, source_id, title, status)
     VALUES (?, 'note', ?, ?, 'pending')
     ON CONFLICT(case_id, source_type, source_id) DO UPDATE SET
       title = excluded.title, status = 'pending', error = NULL, updated_at = datetime('now')`
  ).run(caseId, String(noteId), title);
}

export function deleteKbDoc(caseId: number, sourceType: 'file' | 'note' | 'manual', sourceId: string) {
  db.prepare(
    'DELETE FROM kb_docs WHERE case_id = ? AND source_type = ? AND source_id = ?'
  ).run(caseId, sourceType, sourceId);
}

export function createManualDoc(caseId: number, title: string, content: string): number {
  // 手动新增文本即视为启用该案件知识库
  db.prepare('UPDATE cases SET kb_enabled = 1 WHERE id = ?').run(caseId);
  const sourceId = `manual-${crypto.randomUUID()}`;
  const info = db.prepare(
    `INSERT INTO kb_docs (case_id, source_type, source_id, title, raw_text, status)
     VALUES (?, 'manual', ?, ?, ?, 'pending')`
  ).run(caseId, sourceId, title, content);
  return Number(info.lastInsertRowid);
}

// ---------------- 后台队列 ----------------

let workerRunning = false;

export async function runKbQueue() {
  if (workerRunning || !config.KB_ENABLED) return;
  // 嵌入模型正在下载：暂停索引，下载完成后自动继续
  if (isEmbeddingModelPulling()) return;
  workerRunning = true;
  try {
    // 每轮处理一小批，兼顾吞吐与事件循环响应
    const batch = Math.max(1, Math.min(config.KB_INDEX_BATCH, 50));
    for (let i = 0; i < batch; i++) {
      const next = db.prepare(
        `SELECT d.id FROM kb_docs d
         JOIN cases c ON c.id = d.case_id
         WHERE d.status IN ('pending','stale') AND c.kb_paused = 0
         ORDER BY d.updated_at DESC LIMIT 1`
      ).get() as any;
      if (!next) break;
      await processDoc(next.id);
    }
  } finally {
    workerRunning = false;
  }
}

export function startKbWorker() {
  if (!config.KB_ENABLED) return;
  // 服务异常退出时残留的 processing 状态回退
  db.prepare("UPDATE kb_docs SET status = 'pending' WHERE status = 'indexing'").run();
  // 嵌入模型变化时，旧索引标记为待更新
  db.prepare(
    "UPDATE kb_docs SET status = 'stale' WHERE status = 'ready' AND model IS NOT NULL AND model != ?"
  ).run(config.EMBED_MODEL);

  setInterval(() => { runKbQueue().catch(() => {}); }, 5_000);
  setTimeout(() => { runKbQueue().catch(() => {}); }, 1000);
}
