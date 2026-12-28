# 显密学子 · 镜像文库

将 [xianmixuezi.com](https://www.xianmixuezi.com) 与 [famen.xianmixuezi.com](https://famen.xianmixuezi.com) 镜像为 Astro 静态站，保留原站内容脉络与多级语义路径，便于阅读与检索。

## 工作方式

- `scripts/sync_xianmixuezi.py`：并发限速抓取主站与法门子站（自动归一 `sites.google.com/view/xianmixuezi-fm` 等别名），提取原站导航树（`src/data/nav.json`）与正文 Markdown（`src/content/pages/*.md`），保留原站多级语义路径；图片本地化并优化为 WebP（`public/images/`）；YouTube / Google Drive / Google Docs 嵌入清洗为外链卡片。
- Astro 动态路由 `src/pages/[...slug].astro` 按原站路径生成静态页面，提供目录侧栏、面包屑、右侧阅读排版抽屉（素白/羊皮/护眼/夜间、字号、字体、行距）与一键返回顶部按钮。
- GitHub Actions（`.github/workflows/sync-xianmixuezi.yml`）每周一 03:00 UTC（北京时间 11:00）全量同步，或在推送 Git Tag / 手动触发时运行；校验构建通过后更新 Cloudflare D1 全文搜索索引并推送。

## 本地运行

```bash
python -m venv .venv
.venv/Scripts/pip install -r scripts/requirements-sync.txt   # Windows
.venv/Scripts/python scripts/sync_xianmixuezi.py --include-famen --max-pages 80 --allow-partial
pnpm install
pnpm run dev     # 本地预览
pnpm run build   # 构建输出 dist/
```

## 全文搜索（Cloudflare D1）

- 建表：`db/schema.sql`；生成导入 SQL：`node scripts/build-search-sql.mjs`
- 导入：`npx wrangler d1 execute xianmiwenku-search --remote --file=search-import.sql --yes`
- 服务端检索接口：`functions/api/search.js`

## Google Drive 音视频 / 文档代理（Cloudflare Pages Functions）

- 构建时自动运行 `scripts/build-drive-allowlist.mjs`，从 `src/content/pages/` 与 `scripts/.sync_manifest.json` 提取允许代理的 ID 白名单，生成被 `.gitignore` 忽略的 `functions/_lib/drive-allowlist.generated.js`。
- 代理接口（保持 `src/content/pages/*.md` 原始链接不变，由 `astro.config.mjs` 构建期改写）：
  - `GET/HEAD /api/drive/file/[id]`：流式反代音视频 / PDF / 文档，完整透传 `Range`（206 拖动播放）并自动处理大文件确认页。
  - `GET /api/drive/folder/[id]`：展开公开网盘目录，并为未收录在静态白名单中的子文件/子目录生成 HMAC 签名令牌。
  - `GET/HEAD /api/drive/doc/[type]/[id]`：导出 Google Docs / Slides / Sheets（默认 PDF，下载可选原格式），遇上传的 Office 文件自动回退至原始文件流。
- 可选 Cloudflare Pages 环境变量：
  - `GOOGLE_DRIVE_API_KEY`：配置后优先走 Google Drive API v3（更稳定、减少匿名直链限流），失败自动回退匿名直链。
  - `DRIVE_PROXY_SECRET`：目录子项 HMAC 签名密钥（不设置时使用构建期生成的随机密钥）。

