# 显密学子 · 镜像文库

将 [xianmixuezi.com](https://www.xianmixuezi.com) 与 [famen.xianmixuezi.com](https://famen.xianmixuezi.com) 镜像为 Astro 静态站，保留原站内容脉络与多级语义路径，便于阅读与检索。

## 工作方式

- `scripts/sync_xianmixuezi.py`：并发限速抓取主站与法门子站（自动归一 `sites.google.com/view/xianmixuezi-fm` 等别名），提取原站导航树（`src/data/nav.json`）与正文 Markdown（`src/content/pages/*.md`），保留原站多级语义路径；图片本地化并优化为 WebP（`public/images/`）；YouTube / Google Drive / Google Docs 嵌入清洗为外链卡片。
- Astro 动态路由 `src/pages/[...slug].astro` 按原站路径生成静态页面，提供目录侧栏、面包屑、右侧阅读排版抽屉（素白/羊皮/护眼/夜间、字号、字体、行距）与一键返回顶部按钮。
- GitHub Actions（`.github/workflows/sync-xianmixuezi.yml`）每周一 03:00 UTC（北京时间 11:00）全量同步，或在推送 Git Tag（排除 `static-*`）/ 手动触发时运行；校验构建通过后更新 Cloudflare D1 全文搜索索引并推送，同时将编译后的 `dist/` 打包发布至 GitHub Releases。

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
- 已归档 YouTube 视频 / 播放列表代理映射：
  - `src/data/youtube-drive-map.json` 记录 `youtube_id -> gdrive_file_id` 与播放列表选集映射（已纳入构建期白名单，不改动 `src/content/pages/*.md`，避免被每周自动同步覆盖）。
  - 构建时自动改写为 `/api/drive/file/[id]` 内嵌播放器与 `/data/yt-playlists/[id].json` 选集面板，原 YouTube 链接保留为新窗口打开的「YouTube 备用」。
  - 后续若网盘归档目录新增视频，运行 `pnpm run youtube:map`（`scripts/sync-youtube-drive-map.py`）即可刷新映射表。

## 静态发行版（GitHub Releases）

- 每周一同步流程（`.github/workflows/sync-xianmixuezi.yml`）完成后，会自动将编译后的 `dist/`（含 `dist/images/` 与 `dist/hero.webp` 全部图片）打包为 `xianmiwenku-static-YYYY-MM-DD.tar.gz` 及 `.sha256` 校验文件，发布到 GitHub Releases（标签 `static-YYYY-MM-DD`，自动保留最近 12 期）。若本周无内容同步变更但 `main` 分支已有新提交且尚未发版，同样会发布新版本。
- 手动按需发版：在 GitHub Actions 运行 `Sync xianmixuezi.com` 时勾选 `skip_sync: true`，可直接基于当前 `main` 分支重新打包发布。
- 本地打包与部署：

```bash
pnpm run build
pnpm run release:pack   # 输出到 release-artifacts/

# 下载 Release 资产后校验并解压部署
sha256sum -c xianmiwenku-static-YYYY-MM-DD.tar.gz.sha256
tar -xzf xianmiwenku-static-YYYY-MM-DD.tar.gz
# 或直接解包到静态站点目录
tar -xzf xianmiwenku-static-YYYY-MM-DD.tar.gz --strip-components=1 -C /var/www/xianmiwenku
```

> 纯静态包已内置全部页面与图片，可完全独立离线部署；全文搜索（`/api/search`）与 Google Drive 反代（`/api/drive/*`）需配合 Cloudflare Pages Functions 与 D1，纯静态环境下 Drive 资源仍可通过「原链」按钮访问原地址。
