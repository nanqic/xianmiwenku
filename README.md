# 显密学子 · 镜像文库

将 [xianmixuezi.com](https://www.xianmixuezi.com) 与
[famen.xianmixuezi.com](https://famen.xianmixuezi.com)（Google Sites）镜像为
Astro 静态站，便于在中国大陆等无法直连原站的环境阅读。内容版权归原站及原作者
所有，每篇均附原文链接。

## 工作方式

- `scripts/sync_xianmixuezi.py`：BFS 抓取两站内部链接，提取 Google Sites 正文
  区块，转 Markdown；图片下载本地化并尽量转 WebP；YouTube / Google Docs /
  Drive 嵌入降级为外链提示；站内链接改写为镜像站内路由。
- 内容落在 `src/content/books/*.json` 与 `src/content/chapters/<bookId>/*.md`，
  图片在 `public/images/`（按 URL 哈希去重，多书共享）。
- GitHub Actions（`.github/workflows/sync-xianmixuezi.yml`）每周一、周四
  03:00 UTC（北京时间 11:00）全量同步；有变更时先 `npm run build` 校验，
  通过后才提交推送。仓库需在
  `Settings → Actions → General → Workflow permissions` 开启
  **Read and write permissions**（workflow 已声明 `contents: write`）。
- 安全护栏：`--max-pages` 截断的抓取默认拒绝写盘（手动触发时自动 dry-run）；
  起始页失败、或完整抓取只能到达此前已同步页面的 90% 以下时，拒绝写盘；
  仅完整抓取后才清理已删除的书目/章节。

## 本地运行

```bash
python3 -m venv .venv && .venv/bin/pip install -r scripts/requirements-sync.txt
.venv/bin/python scripts/sync_xianmixuezi.py --include-famen --max-pages 20 --dry-run
.venv/bin/python scripts/sync_xianmixuezi.py --include-famen   # 全量同步
npm install
npm run dev     # 本地预览
npm run build   # 输出 dist/
```

## 全文搜索（Cloudflare D1）

搜索方案参考 [huidengvan/hdcx](https://github.com/huidengvan/hdcx) 的 fayu-api：
正文规范化（去空白标点）后存入 D1，`/api/search`（Pages Function）用 SQL
`instr` 统计出现次数排名，排名结果缓存到 `rank_cache`；段落打包成块存原文，
用于生成带高亮的摘要片段。前端只发一个请求，不加载大索引 JS。

- 建表：`db/schema.sql`；生成导入 SQL：`node scripts/build-search-sql.mjs`
- 导入：`npx wrangler d1 execute xianmiwenku-search --remote --file=search-import.sql --yes`
- 自动更新：在 GitHub 仓库 Secrets 添加 `CLOUDFLARE_API_TOKEN`
  （Cloudflare API Token，需 D1 Edit 权限），同步 Action 会在内容变更时自动导入。

## 部署到 Cloudflare Pages

1. Cloudflare 控制台 → Workers & Pages → Create → Pages → Connect to Git，
   选择本仓库。
2. Build command：`npm run build`；Build output directory：`dist`。
3. 之后每次 Action 同步提交到 `main`，Pages 会自动重新构建部署。
4. 自定义域名：`xmwk.benlaishi.com`；Pages 环境变量可设
   `SITE_URL=https://xmwk.benlaishi.com`。
