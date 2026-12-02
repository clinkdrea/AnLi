# 案理（AnLi）· 律师案件协作平台

律师团队日常案件协作、文书管理、任务跟进的全栈应用。

- 后端：Fastify + SQLite（node:sqlite）
- 前端：React + TypeScript + Tailwind CSS + Vite
- 鉴权：JWT + Cookie，7 天过期
- AI 助手：支持本地 Ollama 或 OpenAI 兼容接口

## 一、环境准备

- Node.js **v22+**（推荐 v24 LTS）
- npm v10+
- Homebrew（macOS 必备，装 Python / sqlite / ghostscript）
- Xcode Command Line Tools（`xcode-select --install`，better-sqlite3 原生编译 + Swift Vision）
- Python 3.11（`brew install python@3.11`，OCR 引擎依赖）
- ghostscript（`brew install ghostscript`，OCR PDF 压缩功能）
- sqlite3 CLI（`brew install sqlite`，备份脚本用）
- （可选）[Ollama](https://ollama.com) 本地大模型，用于 AI 助手功能

## 二、安装

```bash
# 在项目根目录执行
npm install
```

## 三、首次配置（必读）

1. 复制环境变量模板：

   ```bash
   cp server/.env.example server/.env
   ```

2. 编辑 `server/.env`，按本地实际情况修改（**此文件不会上传 GitHub**）：

   | 变量 | 说明 | 默认值 |
   |---|---|---|
   | `ANLI_DATA_DIR` | 数据根目录（SQLite 数据库存放处） | `./data` |
   | `ANLI_TEMPLATES_DIR` | 文书模板目录，可指向本地原始模板库 | `./data/templates` |
   | `PORT` | 后端服务端口 | `3000` |
   | `JWT_SECRET` | JWT 签名密钥，**生产环境务必改长随机串** | 占位符 |
   | `OLLAMA_URL` | 本地 Ollama 服务地址（方式一） | `http://localhost:11434` |
   | `AI_MODEL` | AI 模型名 | `qwen3:8b` |
   | `OPENAI_BASE_URL` / `OPENAI_API_KEY` | 外部 OpenAI 兼容接口（方式二，留空则不启用） | — |
   | `KB_ENABLED` | 是否启用案件知识库（本地 RAG） | `true` |
   | `EMBED_MODEL` | 本地嵌入模型，需先 `ollama pull` | `bge-m3` |
   | `EMBED_DIM` | 向量维度，`0` 表示自动识别 | `0` |
   | `KB_CHUNK_SIZE` / `KB_CHUNK_OVERLAP` | 切块大小 / 重叠字数 | `700` / `120` |
   | `KB_TOP_K` | 每次注入提示词的检索片段数 | `8` |
   | `KB_OCR_ENGINE` | 自动解析引擎：`rapidocr` 通用，`docling` 更适合复杂版面，`vision` 用 macOS Vision，`qwen3-vl` 适合聊天截图/证件/复杂版面 | `rapidocr` |
   | `QWEN_VL_MODEL` | Qwen3-VL 解析模型，需先 `ollama pull qwen3-vl:4b` | `qwen3-vl:4b` |
   | `KB_MAX_AUTO_PARSE` | 单次自动加载最多新建的解析任务数，小文件优先 | `100` |

## 四、启动开发服务（前后端并发）

```bash
# 在项目根目录执行
npm run dev
```

此命令会通过 `concurrently` 同时启动：
- 后端（tsx watch）：`http://localhost:3000`（API 服务）
- 增删改代码自动热重载，无需手动重启
- 前端（Vite）：`http://localhost:5173`（开发服务器）

## 五、访问应用

浏览器打开 **http://localhost:5173** 即可。

> Vite 开发服务器已配置代理，`/api` 请求自动转发到后端 `localhost:3000`，无需关心跨域。

默认管理员账号：

| 账号 | 密码 | 角色 |
|---|---|---|
| `admin` | `admin123` | 系统管理员 |

> ⚠️ 该密码为初始种子账号，仅在本地开发使用。如部署到公网，请登录后尽快在「用户管理」修改密码。

## 六、常用命令

| 命令 | 说明 |
|---|---|
| `npm run dev` | **唯一稳定启动方式**：concurrently 同时启动前后端（热重载） |
| `npm run dev -w server` | 仅启动后端（注意：单独启动时沙箱 shell 结束后进程会被清理） |
| `npm run dev -w client` | 仅启动前端 |
| `npm run build` | 编译前后端产物（server/dist、client/dist） |
| `npm run start -w server` | 生产模式运行后端（需先 build） |
| `npm run preview -w client` | 预览前端构建产物 |

> ⚠️ **重要**：必须在自己的 Terminal 里运行 `npm run dev`。Trae 的沙箱 shell 在每次工具命令结束后会清理后台进程，导致 Vite proxy 报 ECONNREFUSED。concurrently 作为前台主进程组运行时不会被清理。

## 七、注意事项

1. **Node.js 版本**：必须 v22+，低于此版本无法使用内置 `node:sqlite`。
2. **Python 版本**：Docling/PaddleOCR/MinerU 引擎需要 Python 3.11+（系统自带 3.9 不兼容），通过 `brew install python@3.11` 安装。
3. **端口占用**：启动前确保 3000（后端）和 5173（前端）未被占用；可通过 `lsof -iTCP:3000 -sTCP:LISTEN` 检查。
4. **数据安全**：`server/data/` 下存放 SQLite 数据库与案件资料，含敏感信息，已通过 `.gitignore` 排除，不会上传 GitHub。
5. **文书模板**：`ANLI_TEMPLATES_DIR` 指向的目录为本机路径，项目仓库不保存模板文件；如换电脑需重新配置路径或同步模板目录。
6. **AI 助手**：依赖 Ollama 或外部 API，两者都未配置时 AI Tab 会提示连接失败，不影响其他功能。
7. **停止服务**：在运行 `npm run dev` 的终端按 `Ctrl+C` 即可停止前后端。

## 八、项目结构

```
AnLi/
├── client/              前端（React + Vite）
│   └── src/
│       ├── pages/        页面（Dashboard、Cases、CaseDetail 等）
│       ├── components/   组件（case/ 下为案件详情各 Tab，含知识库 KnowledgeTab）
│       ├── api.ts        封装 fetch 调用
│       └── constants.ts 前端共享常量（案件类型、状态）
├── server/              后端（Fastify + node:sqlite）
│   ├── src/
│   │   ├── db/           数据库 schema 与种子数据
│   │   ├── routes/        API 路由（cases、tasks、files 等）
│   │   ├── plugins/      鉴权插件
│   │   └── services/     OCR、知识库索引/检索、审计日志等
│   └── .env              本地配置（不上传）
└── package.json          monorepo 根配置
```

## 九、默认功能一览

- 案件 CRUD、搜索筛选、置顶、近期打开
- 案件详情：概览（二次编辑）、看板（拖拽排序）、资料、证据、任务、时间轴、联系人
- 待办事项：列表/日历视图、可关联案件或个人待办、开庭自动生成高优待办
- 文书模板库浏览、从模板/其他案件复制文书到当前案件
- 评论与 AI 助手右侧双 Tab 面板
- 案件知识库（本地轻量 RAG）：每个案件独立索引，支持资料文件、案情记录、手动文本；本地嵌入 + 关键词/向量混合检索，回答带来源引用
- OCR 文字识别：
  - 多引擎：RapidOCR / PaddleOCR / Docling / Vision（MinerU 已下线）
  - PDF 预压缩（ghostscript，三档）
  - 断点续做、任务暂停/恢复/取消
  - 调度器一键重置（🔄 按钮，解决所有任务卡死）
- 审计日志、用户管理、权限控制

## 十、案件知识库（本地 RAG）

每个案件有独立知识库。资料文件、案情记录和手动文本会自动切块并写入本地向量索引；AI 助手回答前先检索本案片段，并在回答下方标注来源。

首次使用：

1. 安装嵌入模型（二选一）：
   - 推荐：`ollama pull bge-m3`（中文效果更好，1024 维）
   - 或使用已安装的模型：在 `server/.env` 设置 `EMBED_MODEL=nomic-embed-text`
2. 先在案件「文书资料」中上传文件，再打开「知识库」；系统会自动加载并解析，等待文档状态变为「已就绪」。可用「暂停 / 开始加载」控制。
3. 在「检索测试」输入问题，确认能命中相关片段。
4. 回到「AI 助手」提问，回答下方会显示引用来源。

说明：

- 知识库的数据源来自案件「文书资料」中的文件和「案情记录」中的文本；知识库内不提供单独上传，文件请在「文书资料」中管理。
- 进入知识库会自动识别电子版与扫描件：PDF 有文字层直接索引；扫描 PDF/图片会自动创建 OCR 任务并在后台解析，**不需要再跳到 OCR 页面操作**。
- 单次自动加载最多新建 `KB_MAX_AUTO_PARSE` 个解析任务（默认 100），按文件大小优先处理小文件；超出部分会显示「待分批」，暂停后重新开始即可继续。
- 解析进度、失败原因和重试都在「知识库」Tab 内；解析完成后自动进入索引队列。若队列过大，可点「停止待解析」一次性取消本案排队/进行中的任务。
- 图片和扫描版 PDF 可在文档眼睛图标弹窗中切换解析引擎重新解析；选择 `Qwen3-VL` 时，AI 会先自动判断文档类型（聊天记录、证件、合同、表格等）并按对应格式输出，还可填写一段提示词说明文档内容，帮助提高识别准确度（需先 `ollama pull qwen3-vl:4b`，首次解析较慢）。
- Qwen3-VL 模型默认空闲 60 秒后自动从内存卸载（`QWEN_VL_KEEP_ALIVE` 可调），不会长期占用内存；多页任务期间会保持加载以便复用。
- 知识库按案件自动启用。进入知识库后，该案件新上传的文件、OCR 完成的文件以及新增/修改的案情记录都会自动同步。
- `docx` 在 macOS 上用系统 `textutil` 抽取，其他平台回退 `python-docx`；纯文本/Markdown 直接读取。
- 向量数据保存在 `server/data/anli.db` 的 `kb_chunks` 表，属于派生数据，可随时重建。
- 换 `EMBED_MODEL` 后启动服务会把旧索引标为「需更新」，点「开始加载」即可。
- 检索只针对当前案件，权限跟随案件成员；管理员可跨案件访问。
- 设置 `KB_ENABLED=false` 可完全关闭索引与检索，AI 助手退回原有案件上下文模式。
