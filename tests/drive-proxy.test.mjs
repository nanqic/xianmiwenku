import test from 'node:test';
import assert from 'node:assert/strict';

import {
  extractDriveAllowlistFromText,
  buildDriveAllowlist,
} from '../scripts/build-drive-allowlist.mjs';
import {
  parseDriveResourceUrl,
  cleanDriveLabel,
  classifyDriveFilename,
  buildDriveProxyUrls,
} from '../src/utils/drive-links.mjs';

// Ensure the generated allowlist module exists before importing drive-proxy.js
buildDriveAllowlist();

const proxy = await import('../functions/_lib/drive-proxy.js');
const { onRequestGet: fileGet, onRequestHead: fileHead } = await import(
  '../functions/api/drive/file/[id].js'
);
const { onRequestGet: folderGet } = await import('../functions/api/drive/folder/[id].js');
const { onRequestGet: docGet } = await import('../functions/api/drive/doc/[type]/[id].js');

function withMockFetch(impl, fn) {
  const original = globalThis.fetch;
  globalThis.fetch = impl;
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      globalThis.fetch = original;
    });
}

test('extractDriveAllowlistFromText extracts files, open?id, folders, docs and skips forms', () => {
  const sample = `
    [a.mp3](https://drive.google.com/file/d/1U1uwlPF5MLocG2JbfBW0GzgV01_8dXax/preview)
    [b.mp3](https://drive.google.com/open?id=11xUNoCRes9H-jqVIvEeAv_sWou2XnMj5&usp=drive_copy)
    [c.pdf](https://drive.google.com/uc?export=download&id=1HY11DpguJk3F24B0o0e80oIwu4S_0NzH)
    [dir](https://drive.google.com/drive/folders/1wngmUNQFyrIHIYX_PtPusu_uAk53YU2F)
    [dir2](https://drive.google.com/embeddedfolderview?id=1VbRivWQra_XeBE3o9M7MFS9pIMEolzqM#list)
    [slide](https://docs.google.com/presentation/d/1Q4vNiIhmu4-dscPgjN0IpKDITYausBbj/embed)
    [doc](https://docs.google.com/document/d/1AbCdEfGhIjKlMnOpQrStUvWx/edit)
    [form](https://docs.google.com/forms/d/e/1FAIpQLSdjRWf_txatUy_OBh2psBS54g83QAZeUDOOTzDC9pqbBadATQ/viewform)
  `;
  const res = extractDriveAllowlistFromText(sample);
  assert.deepEqual(
    [...res.fileIds].sort(),
    [
      '11xUNoCRes9H-jqVIvEeAv_sWou2XnMj5',
      '1HY11DpguJk3F24B0o0e80oIwu4S_0NzH',
      '1U1uwlPF5MLocG2JbfBW0GzgV01_8dXax',
    ],
  );
  assert.deepEqual(
    [...res.folderIds].sort(),
    ['1VbRivWQra_XeBE3o9M7MFS9pIMEolzqM', '1wngmUNQFyrIHIYX_PtPusu_uAk53YU2F'],
  );
  assert.deepEqual(
    [...res.docKeys].sort(),
    ['document:1AbCdEfGhIjKlMnOpQrStUvWx', 'presentation:1Q4vNiIhmu4-dscPgjN0IpKDITYausBbj'],
  );
});

test('drive-links helpers classify real repository URLs and labels accurately', () => {
  const audio = parseDriveResourceUrl(
    'https://drive.google.com/file/d/1U1uwlPF5MLocG2JbfBW0GzgV01_8dXax/preview',
  );
  assert.equal(audio.kind, 'file');
  assert.equal(cleanDriveLabel('Drive, 满你所有的愿01.mp3', '', audio), '满你所有的愿01.mp3');
  assert.equal(classifyDriveFilename('满你所有的愿01.mp3'), 'audio');
  assert.equal(classifyDriveFilename('02门措上师.WMV'), 'doc');
  assert.equal(classifyDriveFilename('lecture.wma'), 'doc');
  assert.equal(classifyDriveFilename('clip.mp4'), 'video');
  assert.equal(classifyDriveFilename('book.pdf'), 'pdf');
  assert.equal(classifyDriveFilename('icon.svg'), 'other');

  const slide = parseDriveResourceUrl(
    'https://docs.google.com/presentation/d/1Q4vNiIhmu4-dscPgjN0IpKDITYausBbj/present',
  );
  assert.equal(slide.kind, 'doc');
  assert.equal(slide.docType, 'presentation');
  const slideLabel = cleanDriveLabel(
    'present',
    '在新窗口中打开“Presentation, 藏历初十会供念修仪轨 - 略.pptx”',
    slide,
  );
  assert.equal(slideLabel, '藏历初十会供念修仪轨 - 略.pptx');
  const slideUrls = buildDriveProxyUrls(slide, slideLabel);
  assert.equal(slideUrls.mediaType, 'pdf');
  assert.match(slideUrls.proxyUrl, /^\/api\/drive\/doc\/presentation\/1Q4vNiIhmu4-dscPgjN0IpKDITYausBbj\?/);
  assert.match(slideUrls.proxyUrl, /format=pdf/);
  assert.match(slideUrls.downloadUrl, /format=pptx/);
  assert.match(slideUrls.downloadUrl, /download=1/);

  const folder = parseDriveResourceUrl(
    'https://drive.google.com/drive/folders/1VbRivWQra_XeBE3o9M7MFS9pIMEolzqM',
  );
  assert.equal(cleanDriveLabel('前往 Google Drive 查看全部资料', '', folder), '浏览完整网盘目录');

  assert.equal(
    parseDriveResourceUrl(
      'https://docs.google.com/forms/d/e/1FAIpQLSdjRWf_txatUy_OBh2psBS54g83QAZeUDOOTzDC9pqbBadATQ/viewform',
    ),
    null,
  );
  assert.equal(parseDriveResourceUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ'), null);
});

test('SSRF, ID validation, hotlink guard, and HMAC token verification', async () => {
  assert.equal(proxy.isValidDriveId('1U1uwlPF5MLocG2JbfBW0GzgV01_8dXax'), true);
  assert.equal(proxy.isValidDriveId('../evil'), false);
  assert.equal(proxy.isValidDriveId('short'), false);

  assert.equal(proxy.isAllowedUpstreamHost('drive.google.com'), true);
  assert.equal(proxy.isAllowedUpstreamHost('drive.usercontent.google.com'), true);
  assert.equal(proxy.isAllowedUpstreamHost('doc-0s-9k-docs.googleusercontent.com'), true);
  assert.equal(proxy.isAllowedUpstreamHost('www.googleapis.com'), true);
  assert.equal(proxy.isAllowedUpstreamHost('evil.example.com'), false);
  assert.equal(proxy.isAllowedUpstreamHost('googleusercontent.com.evil.com'), false);
  assert.equal(proxy.isAllowedUpstreamHost('169.254.169.254'), false);

  const crossAudio = new Request('https://xmwk.benlaishi.com/api/drive/file/abc', {
    headers: { 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Dest': 'audio' },
  });
  const crossDoc = new Request('https://xmwk.benlaishi.com/api/drive/file/abc', {
    headers: { 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Dest': 'document' },
  });
  const sameOriginAudio = new Request('https://xmwk.benlaishi.com/api/drive/file/abc', {
    headers: { 'Sec-Fetch-Site': 'same-origin', 'Sec-Fetch-Dest': 'audio' },
  });
  assert.equal(proxy.isBlockedHotlink(crossAudio), true);
  assert.equal(proxy.isBlockedHotlink(crossDoc), false);
  assert.equal(proxy.isBlockedHotlink(sameOriginAudio), false);

  const now = 1_700_000_000;
  const exp = now + 3600;
  const sig = await proxy.signToken('secret-123', 'file', '1ChildFileIdAbCdEfGh', exp);
  assert.equal(
    await proxy.verifyToken('secret-123', 'file', '1ChildFileIdAbCdEfGh', sig, String(exp), now),
    true,
  );
  assert.equal(
    await proxy.verifyToken('secret-123', 'file', '1OtherFileIdAbCdEfGh', sig, String(exp), now),
    false,
  );
  assert.equal(
    await proxy.verifyToken('secret-123', 'folder', '1ChildFileIdAbCdEfGh', sig, String(exp), now),
    false,
  );
  assert.equal(
    await proxy.verifyToken('secret-123', 'file', '1ChildFileIdAbCdEfGh', sig, String(now - 1), now),
    false,
  );
  assert.equal(
    await proxy.verifyToken(
      'secret-123',
      'file',
      '1ChildFileIdAbCdEfGh',
      sig,
      String(now + 8 * 86400),
      now,
    ),
    false,
  );
});

test('MIME inference and Content-Disposition enforce RFC 5987 and sandbox dangerous types', () => {
  assert.equal(proxy.inferMimeType('track.mp3', 'application/octet-stream'), 'audio/mpeg');
  assert.equal(proxy.inferMimeType('track.mp3', 'audio/mp3'), 'audio/mpeg');
  assert.equal(proxy.inferMimeType('clip.mp4', 'binary/octet-stream'), 'video/mp4');
  assert.equal(proxy.inferMimeType('doc.pdf', ''), 'application/pdf');
  assert.equal(proxy.inferMimeType('book.epub', 'application/octet-stream'), 'application/epub+zip');

  assert.equal(
    proxy.extractFilenameFromDisposition(`attachment; filename="fallback.mp3"; filename*=UTF-8''%E6%B5%8B%E8%AF%95.mp3`),
    '测试.mp3',
  );

  const inlineMp3 = proxy.buildContentDisposition('满你所有的愿01.mp3', false, 'audio/mpeg');
  assert.ok(inlineMp3.startsWith('inline; '));
  assert.ok(inlineMp3.includes("filename*=UTF-8''"));

  const dlPdf = proxy.buildContentDisposition('讲记.pdf', true, 'application/pdf');
  assert.ok(dlPdf.startsWith('attachment; '));

  const htmlDisp = proxy.buildContentDisposition('page.html', false, 'text/html');
  assert.ok(htmlDisp.startsWith('attachment; '));

  const svgDisp = proxy.buildContentDisposition('pic.svg', false, 'image/svg+xml');
  assert.ok(svgDisp.startsWith('attachment; '));
});

test('parseVirusScanConfirmUrl and detectDriveHtmlError handle Google interstitials', () => {
  const html = `
    <html><body>
      <form action="https://drive.usercontent.google.com/download" id="download-form" method="get">
        <input type="hidden" name="id" value="1U1uwlPF5MLocG2JbfBW0GzgV01_8dXax">
        <input type="hidden" value="t" name="confirm">
        <input type="hidden" name="uuid" value="abcd-1234&amp;x=1">
      </form>
    </body></html>
  `;
  const confirmUrl = proxy.parseVirusScanConfirmUrl(html, 'https://drive.usercontent.google.com/');
  assert.ok(confirmUrl);
  const parsed = new URL(confirmUrl);
  assert.equal(parsed.hostname, 'drive.usercontent.google.com');
  assert.equal(parsed.searchParams.get('confirm'), 't');
  assert.equal(parsed.searchParams.get('uuid'), 'abcd-1234&x=1');

  const evilHtml = `<form id="download-form" action="https://evil.example.com/steal"></form>`;
  assert.equal(
    proxy.parseVirusScanConfirmUrl(evilHtml, 'https://drive.usercontent.google.com/'),
    null,
  );

  assert.equal(proxy.detectDriveHtmlError('Download quota exceeded').status, 503);
  assert.equal(proxy.detectDriveHtmlError('Please Sign in at accounts.google.com').status, 403);
  assert.equal(proxy.detectDriveHtmlError('<html>unexpected</html>').status, 502);
});

test('parseEmbeddedFolderHtml decodes entities, deduplicates, and sorts folders first', () => {
  const html = `
    <a href="https://drive.google.com/file/d/1FileTwoIdAbCdEfGhIj/view?usp=drive_link"><span>02 &amp; 第二讲.mp3</span></a>
    <a href="https://drive.google.com/file/d/1FileOneIdAbCdEfGhIj/view">01 第一讲.mp3</a>
    <a href="https://drive.google.com/file/d/1FileOneIdAbCdEfGhIj/view">01 重复.mp3</a>
    <a href="https://drive.google.com/drive/folders/1SubFolderIdAbCdEfGh">【音频】子目录</a>
    <a href="https://docs.google.com/document/d/1GoogleDocIdAbCdEfGh/edit">说明文档</a>
  `;
  const items = proxy.parseEmbeddedFolderHtml(html);
  assert.equal(items.length, 4);
  assert.equal(items[0].kind, 'folder');
  assert.equal(items[0].name, '【音频】子目录');
  assert.equal(items[1].kind, 'file');
  assert.equal(items[1].name, '01 第一讲.mp3');
  assert.equal(items[2].name, '02 & 第二讲.mp3');
  assert.equal(items[3].kind, 'doc');
  assert.equal(items[3].docType, 'document');
});

test('GET /api/drive/file/[id] forwards Range across 302 redirect and returns 206', async () => {
  const calls = [];
  await withMockFetch(
    async (url, init) => {
      calls.push({ url, range: new Headers(init.headers).get('Range') });
      if (calls.length === 1) {
        return new Response(null, {
          status: 302,
          headers: { location: 'https://doc-0s-9k-docs.googleusercontent.com/docs/securesc/abc' },
        });
      }
      return new Response('AUDIOBYTES', {
        status: 206,
        headers: {
          'Content-Type': 'audio/mpeg',
          'Content-Range': 'bytes 0-9/100',
          'Content-Length': '10',
        },
      });
    },
    async () => {
      const id = '1U1uwlPF5MLocG2JbfBW0GzgV01_8dXax';
      const req = new Request(`https://xmwk.benlaishi.com/api/drive/file/${id}?name=test.mp3`, {
        headers: { Range: 'bytes=0-9' },
      });
      const resp = await fileGet({ request: req, env: {}, params: { id } });
      assert.equal(resp.status, 206);
      assert.equal(resp.headers.get('Content-Range'), 'bytes 0-9/100');
      assert.equal(resp.headers.get('Accept-Ranges'), 'bytes');
      assert.equal(resp.headers.get('Content-Type'), 'audio/mpeg');
      assert.equal(await resp.text(), 'AUDIOBYTES');
      assert.equal(calls.length, 2);
      assert.equal(calls[0].range, 'bytes=0-9');
      assert.equal(calls[1].range, 'bytes=0-9');
    },
  );
});

test('GET /api/drive/file/[id] retries large-file confirm HTML with Range and handles quota 503', async () => {
  const id = '1U1uwlPF5MLocG2JbfBW0GzgV01_8dXax';
  let step = 0;
  await withMockFetch(
    async (url, init) => {
      step++;
      if (step === 1) {
        return new Response(
          `<form id="download-form" action="https://drive.usercontent.google.com/download">
             <input type="hidden" name="id" value="${id}">
             <input type="hidden" name="confirm" value="t">
             <input type="hidden" name="uuid" value="u-999">
           </form>`,
          { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } },
        );
      }
      assert.ok(url.includes('uuid=u-999'));
      assert.equal(new Headers(init.headers).get('Range'), 'bytes=10-19');
      return new Response('0123456789', {
        status: 206,
        headers: {
          'Content-Type': 'application/octet-stream',
          'Content-Range': 'bytes 10-19/500',
          'Content-Length': '10',
        },
      });
    },
    async () => {
      const req = new Request(`https://xmwk.benlaishi.com/api/drive/file/${id}?name=big.mp4`, {
        headers: { Range: 'bytes=10-19' },
      });
      const resp = await fileGet({ request: req, env: {}, params: { id } });
      assert.equal(resp.status, 206);
      assert.equal(resp.headers.get('Content-Type'), 'video/mp4');
      assert.equal(await resp.text(), '0123456789');
    },
  );

  await withMockFetch(
    async () =>
      new Response('<html>Sorry, too many users have viewed or downloaded (quota exceeded)</html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html' },
      }),
    async () => {
      const req = new Request(`https://xmwk.benlaishi.com/api/drive/file/${id}`);
      const resp = await fileGet({ request: req, env: {}, params: { id } });
      assert.equal(resp.status, 503);
      assert.match(resp.headers.get('Content-Type'), /application\/json/);
    },
  );
});

test('HEAD /api/drive/file/[id] sends Range 0-0, reports full Content-Length, cancels body', async () => {
  const id = '1U1uwlPF5MLocG2JbfBW0GzgV01_8dXax';
  let cancelled = false;
  let sentRange = null;
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array([1]));
    },
    cancel() {
      cancelled = true;
    },
  });

  await withMockFetch(
    async (_url, init) => {
      sentRange = new Headers(init.headers).get('Range');
      return new Response(body, {
        status: 206,
        headers: {
          'Content-Type': 'audio/mpeg',
          'Content-Range': 'bytes 0-0/123456',
          'Content-Length': '1',
        },
      });
    },
    async () => {
      const req = new Request(`https://xmwk.benlaishi.com/api/drive/file/${id}?name=talk.mp3`, {
        method: 'HEAD',
      });
      const resp = await fileHead({ request: req, env: {}, params: { id } });
      assert.equal(sentRange, 'bytes=0-0');
      assert.equal(resp.status, 200);
      assert.equal(resp.headers.get('Content-Length'), '123456');
      assert.equal(cancelled, true);
      assert.equal(await resp.text(), '');
    },
  );
});

test('Unauthorized ID rejected with 403; signed child tokens from folder listing are accepted', async () => {
  const unknownId = '1UnknownFileIdNotInList999';
  const badResp = await fileGet({
    request: new Request(`https://xmwk.benlaishi.com/api/drive/file/${unknownId}`),
    env: {},
    params: { id: unknownId },
  });
  assert.equal(badResp.status, 403);

  const allowedFolderId = '1wngmUNQFyrIHIYX_PtPusu_uAk53YU2F';
  const childFileId = '1DynamicChildAudioFile9999';
  const childFolderId = '1DynamicChildSubFolder8888';
  const env = { DRIVE_PROXY_SECRET: 'test-runtime-secret' };

  let signedFileUrl = '';
  let signedFolderUrl = '';
  await withMockFetch(
    async () =>
      new Response(
        `<a href="https://drive.google.com/file/d/${childFileId}/view">01 音频.mp3</a>
         <a href="https://drive.google.com/drive/folders/${childFolderId}">子目录</a>`,
        { status: 200, headers: { 'Content-Type': 'text/html' } },
      ),
    async () => {
      const resp = await folderGet({
        request: new Request(`https://xmwk.benlaishi.com/api/drive/folder/${allowedFolderId}`),
        env,
        params: { id: allowedFolderId },
      });
      assert.equal(resp.status, 200);
      const data = await resp.json();
      assert.equal(data.count, 2);
      const sub = data.items.find((i) => i.id === childFolderId);
      const audio = data.items.find((i) => i.id === childFileId);
      assert.ok(sub?.proxyUrl.includes('sig='));
      assert.ok(audio?.proxyUrl.includes('sig='));
      signedFolderUrl = `https://xmwk.benlaishi.com${sub.proxyUrl}`;
      signedFileUrl = `https://xmwk.benlaishi.com${audio.proxyUrl}`;
    },
  );

  await withMockFetch(
    async () =>
      new Response('MP3DATA', { status: 200, headers: { 'Content-Type': 'audio/mpeg' } }),
    async () => {
      const resp = await fileGet({
        request: new Request(signedFileUrl),
        env,
        params: { id: childFileId },
      });
      assert.equal(resp.status, 200);
      assert.equal(await resp.text(), 'MP3DATA');
    },
  );

  await withMockFetch(
    async () =>
      new Response('', { status: 200, headers: { 'Content-Type': 'text/html' } }),
    async () => {
      const resp = await folderGet({
        request: new Request(signedFolderUrl),
        env,
        params: { id: childFolderId },
      });
      assert.equal(resp.status, 200);
      const data = await resp.json();
      assert.equal(data.count, 0);
    },
  );
});

test('/api/drive/doc/presentation/[id] falls back to Drive file stream when export returns HTML/400', async () => {
  const slideId = '1Q4vNiIhmu4-dscPgjN0IpKDITYausBbj';
  const calls = [];
  await withMockFetch(
    async (url) => {
      calls.push(url);
      if (url.includes('docs.google.com/presentation/')) {
        return new Response('<html>cannot export</html>', {
          status: 400,
          headers: { 'Content-Type': 'text/html' },
        });
      }
      return new Response('PPTXBYTES', {
        status: 200,
        headers: {
          'Content-Type': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
          'Content-Disposition': 'attachment; filename="slides.pptx"',
        },
      });
    },
    async () => {
      const req = new Request(
        `https://xmwk.benlaishi.com/api/drive/doc/presentation/${slideId}?format=pdf&name=仪轨.pptx`,
      );
      const resp = await docGet({
        request: req,
        env: {},
        params: { type: 'presentation', id: slideId },
      });
      assert.equal(resp.status, 200);
      assert.equal(calls.length, 2);
      assert.ok(calls[0].includes('/export/pdf'));
      assert.ok(calls[1].includes('drive.usercontent.google.com/download'));
      assert.equal(await resp.text(), 'PPTXBYTES');
    },
  );
});
