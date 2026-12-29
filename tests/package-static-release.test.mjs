import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import {
  formatBytes,
  countFilesRecursive,
  packageStaticRelease,
} from '../scripts/package-static-release.mjs';

const SCRIPT_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../scripts/package-static-release.mjs',
);

const LONG_CHINESE_ROUTE =
  '八大宝库/法王著作译传/圣者法王如意宝广传/真实光显圣教者圣者法王如意宝广传-善法堂天鼓妙音讲记/第二十四章-喇荣山门大草原-首开极乐大法会';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFixtureSite(rootDir) {
  const distDir = path.join(rootDir, 'dist');
  const imagesDir = path.join(distDir, 'images');
  const dataDir = path.join(rootDir, 'src/data');
  const longPageDir = path.join(distDir, LONG_CHINESE_ROUTE);

  fs.mkdirSync(imagesDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(longPageDir, { recursive: true });

  const indexBytes = Buffer.from('<!doctype html><html><body><h1>显密学子</h1></body></html>\n', 'utf8');
  const heroBytes = Buffer.from([0x52, 0x49, 0x46, 0x46, 0x00, 0x01, 0x02, 0x03]);
  const sampleImgBytes = Buffer.from([0x52, 0x49, 0x46, 0x46, 0xaa, 0xbb, 0xcc, 0xdd, 0xee]);
  const longPageBytes = Buffer.from('<!doctype html><html><body>第二十四章</body></html>\n', 'utf8');

  fs.writeFileSync(path.join(distDir, 'index.html'), indexBytes);
  fs.writeFileSync(path.join(distDir, 'hero.webp'), heroBytes);
  fs.writeFileSync(path.join(imagesDir, 'img-sample.webp'), sampleImgBytes);
  fs.writeFileSync(path.join(longPageDir, 'index.html'), longPageBytes);
  fs.writeFileSync(
    path.join(dataDir, 'sync.json'),
    JSON.stringify({ syncedAt: '2026-12-28 00:13 UTC', pages: 2319, complete: true }, null, 2),
  );

  return {
    distDir,
    indexBytes,
    heroBytes,
    sampleImgBytes,
    longPageBytes,
  };
}

test('formatBytes formats byte counts cleanly across units', () => {
  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatBytes(512), '512 B');
  assert.equal(formatBytes(1024), '1.0 KB');
  assert.equal(formatBytes(1536), '1.5 KB');
  assert.equal(formatBytes(1024 * 1024), '1.00 MB');
  assert.equal(formatBytes(1.5 * 1024 * 1024 * 1024), '1.50 GB');
  assert.equal(formatBytes(-10), '0 B');
});

test('packageStaticRelease rejects invalid date and missing dist/index.html', async () => {
  const tmp = makeTempDir('xmwk-pack-err-');
  try {
    const distDir = path.join(tmp, 'dist');
    fs.mkdirSync(distDir, { recursive: true });

    await assert.rejects(
      () => packageStaticRelease({ rootDir: tmp, distDir, date: '2026/12/29' }),
      /Invalid date/,
    );
    await assert.rejects(
      () => packageStaticRelease({ rootDir: tmp, distDir, date: '2026-02-30' }),
      /Invalid calendar date/,
    );
    await assert.rejects(
      () => packageStaticRelease({ rootDir: tmp, distDir, date: '2026-12-29' }),
      /Missing index\.html/,
    );
    await assert.rejects(
      () =>
        packageStaticRelease({
          rootDir: tmp,
          distDir: path.join(tmp, 'does-not-exist'),
          date: '2026-12-29',
        }),
      /Build output directory not found/,
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('packageStaticRelease archives long UTF-8 Chinese paths, verifies checksum, and emits notes', async () => {
  const tmp = makeTempDir('xmwk-pack-ok-');
  const extractDir = makeTempDir('xmwk-extract-');
  try {
    const fixture = writeFixtureSite(tmp);
    const outDir = path.join(tmp, 'out');
    assert.ok(Buffer.byteLength(LONG_CHINESE_ROUTE, 'utf8') > 180);
    assert.equal(countFilesRecursive(path.join(fixture.distDir, 'images')), 1);
    assert.equal(countFilesRecursive(path.join(fixture.distDir, 'missing')), 0);

    const res = await packageStaticRelease({
      rootDir: tmp,
      distDir: fixture.distDir,
      outDir,
      date: '2026-12-29',
      commitSha: '1234567890abcdef1234567890abcdef12345678',
      repoSlug: 'nanqic/xianmiwenku',
    });

    assert.equal(res.tag, 'static-2026-12-29');
    assert.equal(res.title, '显密文库静态版 (2026-12-29)');
    assert.equal(res.archiveName, 'xianmiwenku-static-2026-12-29.tar.gz');
    assert.equal(res.checksumName, 'xianmiwenku-static-2026-12-29.tar.gz.sha256');
    assert.equal(res.syncedAt, '2026-12-28 00:13 UTC');
    assert.equal(res.pageCount, 2319);
    assert.equal(res.imageCount, 1);
    assert.match(res.sha256, /^[0-9a-f]{64}$/);
    assert.ok(res.archiveSizeBytes > 0);

    const checksumOut = execFileSync('sha256sum', ['-c', res.checksumName], {
      cwd: outDir,
      encoding: 'utf8',
    });
    assert.match(checksumOut, /OK/);

    execFileSync('tar', ['-xzf', res.archivePath, '-C', extractDir]);
    assert.deepEqual(
      fs.readFileSync(path.join(extractDir, 'dist/index.html')),
      fixture.indexBytes,
    );
    assert.deepEqual(
      fs.readFileSync(path.join(extractDir, 'dist/hero.webp')),
      fixture.heroBytes,
    );
    assert.deepEqual(
      fs.readFileSync(path.join(extractDir, 'dist/images/img-sample.webp')),
      fixture.sampleImgBytes,
    );
    assert.deepEqual(
      fs.readFileSync(path.join(extractDir, 'dist', LONG_CHINESE_ROUTE, 'index.html')),
      fixture.longPageBytes,
    );

    const notes = fs.readFileSync(res.notesPath, 'utf8');
    assert.ok(notes.includes(res.tag));
    assert.ok(notes.includes(res.archiveName));
    assert.ok(notes.includes(res.checksumName));
    assert.ok(notes.includes(res.sha256));
    assert.ok(notes.includes('2319 篇'));
    assert.ok(notes.includes('1 张'));
    assert.ok(notes.includes('2026-12-28 00:13 UTC'));
    assert.ok(notes.includes('tar -xzf'));
    assert.ok(notes.includes('--strip-components=1'));
    assert.ok(notes.includes('1234567'));
    assert.ok(notes.includes('https://github.com/nanqic/xianmiwenku/commit/1234567890abcdef1234567890abcdef12345678'));
    assert.ok(notes.includes('原链'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(extractDir, { recursive: true, force: true });
  }
});

test('CLI --github-output emits single-line key=value entries', () => {
  const tmp = makeTempDir('xmwk-pack-cli-');
  try {
    const fixture = writeFixtureSite(tmp);
    const outDir = path.join(tmp, 'out');
    const ghOutput = path.join(tmp, 'github_output.txt');

    execFileSync(
      process.execPath,
      [
        SCRIPT_PATH,
        '--date',
        '2026-12-29',
        '--dist-dir',
        fixture.distDir,
        '--out-dir',
        outDir,
        '--commit',
        'abcdef0123456789',
        '--repo',
        'nanqic/xianmiwenku',
        '--github-output',
        ghOutput,
      ],
      { encoding: 'utf8' },
    );

    const lines = fs.readFileSync(ghOutput, 'utf8').trim().split('\n');
    const map = Object.fromEntries(
      lines.map((line) => {
        const idx = line.indexOf('=');
        return [line.slice(0, idx), line.slice(idx + 1)];
      }),
    );

    assert.equal(map.tag, 'static-2026-12-29');
    assert.equal(map.title, '显密文库静态版 (2026-12-29)');
    assert.equal(map.archive_name, 'xianmiwenku-static-2026-12-29.tar.gz');
    assert.equal(map.archive_path, path.join(outDir, 'xianmiwenku-static-2026-12-29.tar.gz'));
    assert.equal(map.checksum_path, path.join(outDir, 'xianmiwenku-static-2026-12-29.tar.gz.sha256'));
    assert.equal(map.notes_path, path.join(outDir, 'release-notes.md'));
    assert.match(map.sha256, /^[0-9a-f]{64}$/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
