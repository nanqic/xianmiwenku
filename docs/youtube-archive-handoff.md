# 显密文库 YouTube 视频归档至 Google Drive 交接手册

> 本文档供接手的本地/服务器 Agent 或运维人员直接阅读执行。所有代码、排除规则与已筛选清单均已提交在仓库 `https://github.com/nanqic/xianmiwenku` 中，拉取最新代码即可开始。

## 1. 任务背景与目标

- **来源仓库**：`https://github.com/nanqic/xianmiwenku`（从 `src/content/pages/*.md` 共 2,319 个页面提取）
- **为什么不在原云端沙箱执行**：原云端沙箱访问 `youtube.com` 与 `googlevideo.com` 媒体 CDN 出口 IP 不一致（IPv6 vs 云机房 IPv4），导致拉取视频数据固定返回 `HTTP 403 Forbidden`。需要在可正常通过 `yt-dlp` 下载 YouTube 的用户自有电脑或海外 VPS 上执行。
- **目标存储**：用户自有的 5 TB Google Drive（当前已用约 2,201.2 GB，剩余约 **2.9 TB**）
- **目标根目录**：`显密文库-YouTube视频归档`（在 `My Drive` 根目录下自动创建，按站点栏目路径分层）
- **待归档总量统计**（已剔除「有声书」与 `f.hdcxb.net` 已有视频，以 `scripts/youtube_inventory.json` 为准）：
  - **去重播放列表：44 个**（原 74 个，已排除 30 个）
    | 栏目 | 播放列表数 |
    | --- | ---: |
    | 八大宝库 | 17 |
    | 法门类 | 15 |
    | 净土文库原 | 8 |
    | 念修法要 | 3 |
    | 传承源流 | 1 |
  - **去重单条视频：492 条**（原 549 条，已排除 57 条；不含带 `list=` 的播放列表链接）
    | 栏目 | 单条视频数 |
    | --- | ---: |
    | 八大宝库 | 289 |
    | 净土文库原 | 142 |
    | 法门类 | 57 |
    | 传承源流 | 4 |

## 2. 已排除清单说明

排除规则直接内嵌在 `scripts/youtube_inventory.json` 的 `exclusions` 字段中，并在 `scripts/archive_youtube_to_gdrive.py --build-inventory` 及运行时自动生效（包括播放列表内嵌的已排除 `video_id`，如《显密课诵》中的 `a4Ae8kMY_7s`）：

- **排除栏目（有声书）**：15 个有声书播放列表（0 条独立单条视频）。
- **已核对存在于 `f.hdcxb.net` 的内容**（来源：`https://f.hdcxb.net/jmy/菩提道次第广论/` 与 `https://f.hdcxb.net/jmy/xmfw/` 及其子目录，已按实际文件名与时长核对）：
  - **15 个播放列表**（约省下 331 条视频）：
    - 广论四部曲（道前基础 44、下士道 58、中士道 31、上士道 80）→ `jmy/菩提道次第广论/` & `xmfw/ptdcdgl/`
    - 前行系列二（注意 `f.hdcxb.net` 目录编号与本站偏移一位：**`s2` → 系列一，`s3` → 系列二，`s4` → 系列三**）：《听闻轨理》（15讲）→ `xmfw/s3/01/`；《暇满难得》（17讲）→ `xmfw/s3/02/`
    - 前行系列三：《三殊胜》（10讲）、《备忘录·暇满难得》（11讲）、《备忘录·闻法行为》（6讲）、《四依法》（2讲）→ `xmfw/s4/`
    - 《净心法要》（19讲）→ `xmfw/04甘露系列/09 净心法要/`
    - 《因果的奥秘》（30讲）、《珍惜暇满》（3讲）、《念死无常》（2讲）、《金刚萨埵如意修法宝珠讲记》（3讲）→ `xmfw/misc/`（合并 DVD 版，已用 `ffprobe` 核验时长）
  - **57 条单条视频**：
    - `xmfw/03净土课程/劝发菩提心/`：《劝发菩提心文》第 1–9 讲（9 条）
    - `xmfw/05弥勒课程/08百法明门论/`：《大乘百法明门论直解》（9 条，YouTube ID 精确匹配）
    - `xmfw/s3/03/`：系列二·普贤上师言教《四法印颂讲记》第 144–153、157 讲（11 条）
    - `xmfw/s4/`：系列三·祖师心髓《法海奇珍》01–05 + 《无常要诀》第 154–156 讲（8 条）
    - `xmfw/misc/`：《佛说十善业道经》第 1–10 讲（10 条）、《中观纲要》第 1–8 讲（8 条）、《佛说盂兰盆经》念诵视频 `a4Ae8kMY_7s`（1 条）、《珍惜暇满·问答》`CmG0LdJL4sM`（1 条）
- **刻意保留的边界项**（避免误删不同版本或未收录视频）：
  - 广论 3 个单行本播放列表（《如何讲闻修习》16 讲、《来世的忧患》6 讲、《安乐的依处》14 讲）及《菩提道次第广论修心法·道前基础》（21 讲）：镜像站无独立单行本/修心法文件。
  - 八大宝库/般若文库独立版四法印（《诸行无常》15 条、《有漏皆苦》25 讲）：与 `xmfw/s3/03/` 的前行正文 11 讲四法印颂不同。
  - 《随念三宝经》（10 讲）：`xmfw/04随念三宝经释/` 仅有音频和文档、无视频。
  - 《佛说盂兰盆经》讲记（3 条）：`xmfw/misc/` 仅有念诵视频、无讲记视频。
  - 《诫吾乡初发心学佛者书》（2 条，`6B56Lr5AXls`、`T0Xqt4f36aA`）：`xmfw/misc/` 仅有十善业道经 1–10 讲。
  - 《纪念法王圆寂20周年｜如何得法王意传加持》（`AQCwddVBKOM`）：`xmfw/法王如意宝广传/` 为正文第 1–44 讲，不含此纪念视频。

## 3. 必须遵守的硬性规则

1. **零转码优先，仅在必要时转码**
   - 下载优先选择浏览器原生支持的 `H.264 (avc1) + AAC .mp4` 或 `VP9 + Opus .webm`。
   - 用 `ffprobe` 实测编码，**以下组合保持原文件不转码**：
     - `.mp4` / `.m4v`：`h264` + `yuv420p` +（`aac` / `mp3` / 无音轨）
     - `.webm`：`vp8` / `vp9` / `av1` +（`opus` / `vorbis` / 无音轨）
   - 仅当不满足上述条件时（例如老旧 `mpeg4/mp4v`、`hevc`、`10-bit` 或 `.mkv`），才调用 `ffmpeg` 转码为 `libx264 -pix_fmt yuv420p -crf 23 -preset medium -c:a aac -b:a 128k -movflags +faststart` 的 `.mp4`（已内置在脚本中）。
2. **用完即删本地临时文件**：每条视频上传完成（或失败）后立即清理临时目录，无需服务器拥有 TB 级磁盘（建议留出至少 20 GB 可用空间即可）。
3. **默认保持网盘目录私有**：切勿未经用户明确确认执行任何公开分享命令（如 `rclone link` 或设为 `anyone with link`）。
4. **严守每日上传限额与断点记录**：Google Drive 单账号单日上传硬上限约 **750 GB / 24h**。脚本默认 `--daily-gb-limit 650`（按 UTC 自然日统计），并在每条完成后原子写入 `state.json`。
5. **妥善保管 `state.json`**：它同时是**断点续传状态文件**和 **`youtube_id -> gdrive_file_id` 映射表**，后续把这些视频接入站点 Cloudflare 代理时直接依赖它。
6. **遇风控立即停机，不要硬绕**：脚本检测到 `confirm you're not a bot` / `Sign in to confirm` / `CAPTCHA` 会以退出码 `2` 中止；遇到后请通知用户调整网络、降低并发/增大 `--sleep`，或由用户自行提供 `--cookies`。

## 4. 仓库内交付文件

| 文件 | 用途 |
| --- | --- |
| `scripts/archive_youtube_to_gdrive.py` | 断点续传归档主脚本（Python 3.10+ 纯标准库，调用 `yt-dlp`、`ffmpeg`/`ffprobe`、`rclone`） |
| `scripts/youtube_inventory.json` | 唯一清单文件：已应用排除规则生成的 44 个播放列表 + 492 条单条视频（内嵌 `exclusions` 与 `excluded_video_ids`） |
| `docs/youtube-archive-handoff.md` | 本交接手册 |

> 如站点后续每周自动同步新增了 YouTube 链接，可在仓库根目录重新执行 `python3 scripts/archive_youtube_to_gdrive.py --build-inventory` 刷新清单（会自动读取并保留 `scripts/youtube_inventory.json` 内嵌的 `exclusions` 规则）。

## 5. 目标服务器执行 SOP

以下假设目标服务器为 Ubuntu / Debian Linux，且建议把工作目录 `yt-archive-work` 放在仓库外（例如 `~/yt-archive-work`），避免污染 Git 工作区。

### 5.1 拉取仓库与安装依赖

```bash
# 1. 拉取或更新仓库
git clone https://github.com/nanqic/xianmiwenku.git   # 若已存在则 cd xianmiwenku && git pull origin main
cd xianmiwenku

# 2. 安装系统工具：ffmpeg/ffprobe、nodejs（供 yt-dlp 解 JS）、python3-venv、rclone、tmux
sudo apt-get update
sudo apt-get install -y ffmpeg nodejs python3-venv curl tmux unzip
curl -fsSL https://rclone.org/install.sh | sudo bash

# 3. 创建独立 venv 安装最新版 yt-dlp 及官方 EJS 组件
python3 -m venv ~/yt-archive-venv
~/yt-archive-venv/bin/pip install -U "yt-dlp[default]" yt-dlp-ejs

# 4. 确认版本
~/yt-archive-venv/bin/yt-dlp --version
ffmpeg -version | head -n 1
rclone version | head -n 1
node --version
```

> 若服务器上 `yt-dlp` 不在默认 `PATH`，后续命令统一通过 `--yt-dlp-bin ~/yt-archive-venv/bin/yt-dlp` 指定（脚本会自动检测 `node`/`deno` 并传入 `--js-runtimes`）。

### 5.2 配置 `rclone` 连接 Google Drive

```bash
rclone config
```

交互要点：
- `n` 新建 remote，名称填 `gdrive`（与脚本默认 `--rclone-remote gdrive` 一致）。
- Storage 类型选择 `drive`（Google Drive）。
- **强烈建议填写用户自建的 Google Cloud OAuth `client_id` 与 `client_secret`**（在 Google Cloud Console 启用 Google Drive API 并创建桌面端 OAuth 凭证）。如果不填而使用 rclone 公共客户端，高频列目录/上传很容易遇到分钟级 `RATE_LIMIT_EXCEEDED`。
- `scope` 选 `1`（Full access to all files）。
- 若是无浏览器的远程服务器，按提示在本地电脑执行 `rclone authorize "drive" ...` 并把授权 token 粘回终端。

验证连通性与剩余空间：

```bash
rclone about gdrive:
```

确认输出总空间约 5 TB、剩余空间约 2.9 TB 即可继续。

### 5.3 先做 5 条试跑验证（必做）

使用包含 5 条短视频的播放列表 `PLLFRYpO3Y0n4zScZOjnGCBwi0TBrEYGAt`（`上师祈祷文` / `益西上师祈祷文`）进行端到端验证：

```bash
# 先 dry-run 检查路径和 yt-dlp 是否通畅（不下载、不上传）
python3 scripts/archive_youtube_to_gdrive.py \
  --dry-run \
  --playlist PLLFRYpO3Y0n4zScZOjnGCBwi0TBrEYGAt \
  --limit 5 \
  --yt-dlp-bin ~/yt-archive-venv/bin/yt-dlp \
  --work-dir ~/yt-archive-work

# 正式试跑 5 条
python3 scripts/archive_youtube_to_gdrive.py \
  --playlist PLLFRYpO3Y0n4zScZOjnGCBwi0TBrEYGAt \
  --limit 5 \
  --yt-dlp-bin ~/yt-archive-venv/bin/yt-dlp \
  --work-dir ~/yt-archive-work
```

试跑验收清单（全部通过后再启动批量任务）：
1. 脚本退出码为 `0`，输出 `[summary] uploaded=5 ...`（或已存在则 `skipped`）。
2. 检查 `~/yt-archive-work/state.json`：每条记录均含 `gdrive_file_id`、`drive_folder_id`、`vcodec`、`acodec`、`transcoded`（`false` 为零转码，`true` 为已转码）。
3. 检查 Drive 目录确实存在这 5 个文件且大小正常：
   ```bash
   rclone ls "gdrive:显密文库-YouTube视频归档/传承源流/法脉传承/益西彭措堪布/上师祈祷文"
   ```
4. 确认临时目录已清空：`ls -la ~/yt-archive-work/` 不再残留视频文件（`tmp/` 应已删除或为空）。
5. 请用户抽查 Google Drive 中的 1–2 个视频确认画质与在线播放正常。

### 5.4 在 `tmux` 中按栏目或全量断点续传

全量任务耗时较长（且可能跨天触发 650 GB/天限额），**务必在 `tmux` 会话中运行**，并把日志落盘：

```bash
tmux new -s yt-archive
```

推荐先按栏目分批推进（随时可用 `Ctrl+C` 中断，重跑同一命令会自动跳过已上传视频及已排除视频）：

```bash
# 查看当前总进度、排除统计与今日已上传流量
python3 scripts/archive_youtube_to_gdrive.py --status --work-dir ~/yt-archive-work

# 示例 1：按栏目依次归档（推荐顺序：先小后大；已排除有声书）
for sec in "传承源流" "念修法要" "法门类" "净土文库原" "八大宝库"; do
  python3 scripts/archive_youtube_to_gdrive.py \
    --section "$sec" \
    --yt-dlp-bin ~/yt-archive-venv/bin/yt-dlp \
    --work-dir ~/yt-archive-work \
    --daily-gb-limit 650 \
    --sleep 3 \
    2>&1 | tee -a ~/yt-archive-work/archive.log
done

# 示例 2：一键全量续跑（自动跳过 state.json、目标目录已存在文件及 excluded_video_ids）
python3 scripts/archive_youtube_to_gdrive.py \
  --all \
  --yt-dlp-bin ~/yt-archive-venv/bin/yt-dlp \
  --work-dir ~/yt-archive-work \
  --daily-gb-limit 650 \
  --sleep 3 \
  2>&1 | tee -a ~/yt-archive-work/archive.log
```

常用运维命令：

- **脱离 `tmux` 保持后台运行**：按 `Ctrl+B`，松开后按 `D`；重新接回：`tmux attach -t yt-archive`。
- **只跑播放列表或只跑单条视频**：加 `--playlists-only` 或 `--videos-only`。
- **重试临时失败项**：追加 `--retry-failed`（标记为 `permanent: true` 的已删/私享视频会自动跳过）。
- **遭遇 YouTube 限流/频繁 429**：调大 `--sleep 8`（实际等待为 `sleep ~ 1.5*sleep` 随机抖动），或在用户自行同意并导出的前提下追加 `--cookies /path/to/cookies.txt`。
- **磁盘保护**：脚本仅在单条下载/转码/上传期间占用临时空间，每条结束后在 `finally` 中自动清理 `~/yt-archive-work/tmp/<video_id>`。

退出码说明：
- `0`：正常结束（或达到 `--limit` / `--daily-gb-limit` 后安全退出，次日续跑即可）。
- `1`：缺少依赖或清单文件。
- `2`：触发 YouTube 人机验证/登录门禁（`BotCheckError`），已保存 `state.json` 并立即中止。
- `3`：连续失败次数达到 `--max-consecutive-errors`（默认 `5`），已保存 `state.json` 并安全退出。

### 5.5 归档完成后的下一步（接入本站代理）

1. **定期备份 `~/yt-archive-work/state.json`**（不要提交含私人信息的日志；`state.json` 可单独备份到用户的私人网盘或本地安全位置）。
2. **`state.json` 结构要点**（供后续站点接入脚本使用）：
   - `videos.<youtube_id>.gdrive_file_id`：Google Drive 文件 ID
   - `videos.<youtube_id>.drive_folder_id`：Google Drive 目录 ID
   - `videos.<youtube_id>.drive_path`：完整网盘路径
   - `videos.<youtube_id>.vcodec` / `acodec` / `transcoded` / `size_bytes`
   - `folders.<drive_subpath>`：目录 ID 缓存
   - `failed.<youtube_id>`：永久失效或待重试视频及原因
3. **接入站点时的注意事项**（待用户确认后再做）：
   - 只有用户确认将 `显密文库-YouTube视频归档`（或其子目录）设为「知道链接的人可查看」，`xianmiwenku` 的 Cloudflare Pages Functions 匿名直链代理才能读取这些文件（或为 Cloudflare Pages 配置专用 API Key/OAuth）。
   - 建议在构建期（`astro.config.mjs` / `scripts/build-drive-allowlist.mjs`）读取一份独立的 `youtube_id -> gdrive_file_id` 映射表做改写和加白，**避免直接修改 `src/content/pages/*.md`**，防止被每周一自动运行的 `scripts/sync_xianmixuezi.py` 覆盖。
   - 另外请留意：Google Drive 对高热度单文件存在日下载配额限制，因此原 YouTube 链接仍建议保留作为「原链」备用。

> **状态更新**：以上接入已完成。`显密文库-YouTube视频归档` 已设为只读公开链接（不可搜索发现），并通过 `scripts/sync-youtube-drive-map.py` 生成 `src/data/youtube-drive-map.json`（不修改 `src/content/pages/*.md`）。构建期自动将已归档视频和播放列表改写为本站 `/api/drive/file/[id]` 代理播放器与 `/data/yt-playlists/[id].json` 选集列表，原 YouTube 链接保留为新窗口打开的「YouTube 备用」。后续新增归档后执行 `pnpm run youtube:map` 刷新即可。

## 6. 备注：站点播放器兼容性修复已同步推送

此前发现老旧 `mpeg4 (mp4v)` 编码的 `.mp4` 在浏览器 `<video>` 中会出现「无画面、只有声音」的问题，已在仓库 `main` 分支完成修复并推送：
- `astro.config.mjs`：静态 `<video>` 改为 `preload="metadata"` 并携带 `data-drive-download`。
- `src/components/DriveMediaEnhancer.astro`：检测到视频轨不可解码（`videoWidth === 0 && videoHeight === 0` 或 `MEDIA_ERR_DECODE`，以及 `HEAD` 探测确认正常的 `MEDIA_ERR_SRC_NOT_SUPPORTED`）时，自动暂停、移除 `<video>` 播放器，降级为仅下载。
- `src/styles/global.css`：新增 `.drive-player-fallback` 提示条样式。
