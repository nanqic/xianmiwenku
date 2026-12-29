#!/usr/bin/env node
// Packages compiled static site output (dist/) into a timestamped .tar.gz archive,
// SHA-256 checksum file, and Chinese Markdown release notes for GitHub Releases.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function formatBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n < 0) return '0 B';
  if (n < 1024) return `${Math.round(n)} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(2)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function countFilesRecursive(dir) {
  if (!dir || !fs.existsSync(dir)) return 0;
  let stat;
  try {
    stat = fs.statSync(dir);
  } catch {
    return 0;
  }
  if (!stat.isDirectory()) return 0;

  let count = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      count += countFilesRecursive(full);
    } else if (entry.isFile()) {
      count += 1;
    }
  }
  return count;
}

export function detectTarFormatArgs() {
  try {
    const version = execFileSync('tar', ['--version'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    if (/GNU tar/i.test(version)) {
      return ['--format=posix'];
    }
    return ['--format=pax'];
  } catch {
    return ['--format=pax'];
  }
}

function validateIsoDate(date) {
  if (typeof date !== 'string' || !DATE_RE.test(date)) {
    throw new Error(`Invalid date "${date}". Expected YYYY-MM-DD.`);
  }
  const [y, m, d] = date.split('-').map(Number);
  const parsed = new Date(Date.UTC(y, m - 1, d));
  if (
    parsed.getUTCFullYear() !== y ||
    parsed.getUTCMonth() !== m - 1 ||
    parsed.getUTCDate() !== d
  ) {
    throw new Error(`Invalid calendar date "${date}". Expected a real YYYY-MM-DD date.`);
  }
}

function computeFileSha256(filePath) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

function readSyncMeta(rootDir) {
  const syncPath = path.join(rootDir, 'src/data/sync.json');
  if (!fs.existsSync(syncPath)) {
    return { syncedAt: '', pageCount: null };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(syncPath, 'utf8'));
    const syncedAt = typeof parsed?.syncedAt === 'string' ? parsed.syncedAt.trim() : '';
    const pageCount =
      typeof parsed?.pages === 'number' && Number.isFinite(parsed.pages) ? parsed.pages : null;
    return { syncedAt, pageCount };
  } catch {
    return { syncedAt: '', pageCount: null };
  }
}

export function buildReleaseNotes({
  tag,
  date,
  archiveName,
  checksumName,
  archiveSizeBytes,
  sha256,
  commitSha = '',
  syncedAt = '',
  pageCount = null,
  imageCount = 0,
  repoSlug = '',
}) {
  const shortSha = commitSha ? commitSha.slice(0, 7) : '';
  const commitDisplay = shortSha
    ? repoSlug
      ? `[\`${shortSha}\`](https://github.com/${repoSlug}/commit/${commitSha})`
      : `\`${shortSha}\``
    : '未知';

  const metaLines = [
    `- **版本标签**：\`${tag}\``,
    `- **打包日期**：${date}`,
    `- **内容同步时间**：${syncedAt || '未记录'}`,
    `- **收录页面数**：${pageCount !== null ? `${pageCount} 篇` : '未知'}`,
    `- **内置图片数**：${imageCount} 张（位于 \`dist/images/\`，另含首页背景图 \`dist/hero.webp\`）`,
    `- **压缩包大小**：${formatBytes(archiveSizeBytes)}（\`${archiveName}\`）`,
    `- **对应提交**：${commitDisplay}`,
    `- **SHA-256**：\`${sha256}\``,
  ];

  return `## 显密文库静态版（${date}）

每周自动同步完成后打包发布的完整静态站点归档，包含全部页面 HTML、样式脚本与本地化 WebP 图片，解压即可直接部署到任意静态托管或 Web 服务器。

### 快照信息

${metaLines.join('\n')}

### 校验与解压

\`\`\`bash
# 1. 校验文件完整性
sha256sum -c ${checksumName}

# 2. 解压（包含顶层 dist/ 目录）
tar -xzf ${archiveName}
\`\`\`

### 本地预览与静态部署

\`\`\`bash
# 本地临时预览（任选其一）
python3 -m http.server -d dist 8080
npx serve dist

# 直接部署到 Nginx / Caddy 等静态目录
mkdir -p /var/www/xianmiwenku
tar -xzf ${archiveName} --strip-components=1 -C /var/www/xianmiwenku
\`\`\`

> **说明**
> - 所有页面与图片均已内置在压缩包中，可完全独立离线部署，不依赖外部图床。
> - 全文搜索（\`/api/search\`）与 Google Drive 同源反代（\`/api/drive/*\`）依赖 Cloudflare Pages Functions 与 D1；纯静态部署环境下搜索页会提示未连接，Drive 资源仍可通过页面内保留的「原链」按钮直接访问原链接。
`;
}

export async function packageStaticRelease({
  rootDir = ROOT,
  distDir = path.join(rootDir, 'dist'),
  outDir = path.join(rootDir, 'release-artifacts'),
  date = new Date().toISOString().slice(0, 10),
  commitSha = '',
  repoSlug = '',
} = {}) {
  validateIsoDate(date);

  const resolvedDist = path.resolve(distDir);
  if (!fs.existsSync(resolvedDist) || !fs.statSync(resolvedDist).isDirectory()) {
    throw new Error(`Build output directory not found: ${resolvedDist}. Run "pnpm run build" first.`);
  }
  const indexHtml = path.join(resolvedDist, 'index.html');
  if (!fs.existsSync(indexHtml) || !fs.statSync(indexHtml).isFile()) {
    throw new Error(`Missing index.html in ${resolvedDist}. Run "pnpm run build" first.`);
  }

  const resolvedOut = path.resolve(outDir);
  fs.mkdirSync(resolvedOut, { recursive: true });

  const tag = `static-${date}`;
  const title = `显密文库静态版 (${date})`;
  const archiveName = `xianmiwenku-static-${date}.tar.gz`;
  const checksumName = `${archiveName}.sha256`;

  const archivePath = path.join(resolvedOut, archiveName);
  const checksumPath = path.join(resolvedOut, checksumName);
  const notesPath = path.join(resolvedOut, 'release-notes.md');

  if (fs.existsSync(archivePath)) {
    fs.unlinkSync(archivePath);
  }

  const tarArgs = [
    ...detectTarFormatArgs(),
    '-czf',
    archivePath,
    '-C',
    path.dirname(resolvedDist),
    path.basename(resolvedDist),
  ];
  execFileSync('tar', tarArgs, { stdio: 'inherit' });

  const archiveSizeBytes = fs.statSync(archivePath).size;
  const sha256 = await computeFileSha256(archivePath);
  fs.writeFileSync(checksumPath, `${sha256}  ${archiveName}\n`, 'utf8');

  const { syncedAt, pageCount } = readSyncMeta(rootDir);
  const imageCount = countFilesRecursive(path.join(resolvedDist, 'images'));
  const notes = buildReleaseNotes({
    tag,
    date,
    archiveName,
    checksumName,
    archiveSizeBytes,
    sha256,
    commitSha: commitSha.trim(),
    syncedAt,
    pageCount,
    imageCount,
    repoSlug: repoSlug.trim(),
  });
  fs.writeFileSync(notesPath, notes, 'utf8');

  return {
    tag,
    title,
    date,
    archiveName,
    checksumName,
    archivePath,
    checksumPath,
    notesPath,
    archiveSizeBytes,
    sha256,
    syncedAt,
    pageCount,
    imageCount,
  };
}

function parseCliArgs(argv) {
  const opts = {};
  const allowed = new Set(['date', 'dist-dir', 'out-dir', 'commit', 'repo', 'github-output']);
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) {
      throw new Error(`Unexpected positional argument: ${arg}`);
    }
    const eq = arg.indexOf('=');
    const key = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
    if (!allowed.has(key)) {
      throw new Error(`Unknown option: --${key}`);
    }
    let val;
    if (eq === -1) {
      if (i + 1 >= argv.length) {
        throw new Error(`Missing value for --${key}`);
      }
      val = argv[i + 1];
      i += 1;
    } else {
      val = arg.slice(eq + 1);
    }
    opts[key] = val;
  }
  return opts;
}

function resolveCommitSha(explicit) {
  if (explicit) return explicit;
  if (process.env.GITHUB_SHA) return process.env.GITHUB_SHA;
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return '';
  }
}

function appendGithubOutputs(filePath, entries) {
  const lines = [];
  for (const [key, value] of Object.entries(entries)) {
    const str = String(value ?? '');
    if (/[\r\n]/.test(str)) {
      throw new Error(`Refusing to write multiline value for GITHUB_OUTPUT key "${key}".`);
    }
    lines.push(`${key}=${str}`);
  }
  fs.appendFileSync(filePath, `${lines.join('\n')}\n`, 'utf8');
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  const result = await packageStaticRelease({
    rootDir: ROOT,
    distDir: opts['dist-dir'] || path.join(ROOT, 'dist'),
    outDir: opts['out-dir'] || path.join(ROOT, 'release-artifacts'),
    date: opts.date || undefined,
    commitSha: resolveCommitSha(opts.commit),
    repoSlug: opts.repo || process.env.GITHUB_REPOSITORY || '',
  });

  if (opts['github-output']) {
    appendGithubOutputs(opts['github-output'], {
      tag: result.tag,
      title: result.title,
      archive_name: result.archiveName,
      archive_path: result.archivePath,
      checksum_path: result.checksumPath,
      notes_path: result.notesPath,
      sha256: result.sha256,
    });
  }

  console.log(
    `[release:pack] ${result.tag} -> ${result.archivePath} (${formatBytes(result.archiveSizeBytes)}, ${result.imageCount} images, sha256=${result.sha256})`,
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(`[release:pack] ${err.message}`);
    process.exit(1);
  });
}
