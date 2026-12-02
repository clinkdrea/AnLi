// 统一配置：优先读环境变量，支持从 server/.env 文件加载（无需额外依赖）
import fs from 'node:fs';
import path from 'node:path';

// 简易 .env 加载（存在则解析，不覆盖已有环境变量）
const envFile = path.resolve(process.cwd(), '.env');
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, 'utf-8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (!m) continue;
    const key = m[1];
    let val = m[2].trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = val;
  }
}

// 相对路径基于服务端工作目录（server/）解析
function resolvePath(p: string): string {
  return path.isAbsolute(p) ? p : path.resolve(process.cwd(), p);
}

export const config = {
  // 数据根目录：数据库、案件资料、导出、备份
  DATA_DIR: resolvePath(process.env.ANLI_DATA_DIR || './data'),
  // 案件资料文件夹
  CASES_DIR: process.env.ANLI_CASES_DIR ? resolvePath(process.env.ANLI_CASES_DIR) : '',
  // 文书模板文件夹（仅本地留档，不上传 GitHub；可指向任意外部模板库）
  TEMPLATES_DIR: process.env.ANLI_TEMPLATES_DIR ? resolvePath(process.env.ANLI_TEMPLATES_DIR) : '',
  // 法律 skills 库（cat-xierluo/legal-skills），默认放在数据目录下，不纳入 git
  LEGAL_SKILLS_DIR: process.env.ANLI_LEGAL_SKILLS_DIR
    ? resolvePath(process.env.ANLI_LEGAL_SKILLS_DIR)
    : resolvePath((process.env.ANLI_DATA_DIR || './data') + '/legal-skills'),
  // 案件导出文件夹
  EXPORTS_DIR: process.env.ANLI_EXPORTS_DIR ? resolvePath(process.env.ANLI_EXPORTS_DIR) : '',
  JWT_SECRET: process.env.JWT_SECRET || 'anli-local-secret-change-me',
  PORT: Number(process.env.PORT || 3000),
  // AI 配置
  OLLAMA_URL: process.env.OLLAMA_URL || 'http://localhost:11434',
  OPENAI_BASE_URL: process.env.OPENAI_BASE_URL || '',
  OPENAI_API_KEY: process.env.OPENAI_API_KEY || '',
  AI_MODEL: process.env.AI_MODEL || 'qwen3:8b',
  // AI 助手可选模型（默认本地 ollama）
  AI_MODELS: (process.env.AI_MODELS || 'qwen3:8b,qwen3.6:27b')
    .split(',').map((s) => s.trim()).filter(Boolean),

  // ---------- 案件知识库（本地轻量 RAG）----------
  KB_ENABLED: process.env.KB_ENABLED !== 'false',
  // 嵌入模型：默认 bge-m3（中文友好，1024 维）；本地未安装时可用外部 OpenAI 兼容接口
  EMBED_MODEL: process.env.EMBED_MODEL || 'bge-m3',
  // 期望维度：0 表示自动识别。换模型后如维度变化，旧的 chunk 会因维度不一致而无法命中
  EMBED_DIM: Number(process.env.EMBED_DIM || 0),
  OPENAI_EMBED_MODEL: process.env.OPENAI_EMBED_MODEL || 'text-embedding-3-small',
  KB_CHUNK_SIZE: Number(process.env.KB_CHUNK_SIZE || 700),
  KB_CHUNK_OVERLAP: Number(process.env.KB_CHUNK_OVERLAP || 120),
  KB_TOP_K: Number(process.env.KB_TOP_K || 8),
  KB_MIN_SCORE: Number(process.env.KB_MIN_SCORE || 0.2),
  // 每轮索引处理的文档数（大批量案卷可适当调大）
  KB_INDEX_BATCH: Number(process.env.KB_INDEX_BATCH || 10),
  // 知识库自动解析引擎：rapidocr 通用；docling 更适合版面/表格复杂的 PDF
  KB_OCR_ENGINE: process.env.KB_OCR_ENGINE || 'rapidocr',
  // 单次「一键入库」最多新建多少个解析任务，避免大案卷一次堆积几千个 OCR 任务
  KB_MAX_AUTO_PARSE: Number(process.env.KB_MAX_AUTO_PARSE || 100),
};
