import test from 'node:test';
import assert from 'node:assert/strict';

import { buildDriveAllowlist } from '../scripts/build-drive-allowlist.mjs';
import {
  parseYouTubeUrl,
  isGenericYouTubeLabel,
  cleanYouTubeLabel,
  loadYouTubeDriveMap,
  buildYouTubeVideoProxyUrls,
  buildYouTubePlaylistJsonUrl,
} from '../src/utils/youtube-links.mjs';

// Ensure the generated allowlist includes mapped YouTube archive Drive IDs
const allowlistStats = buildDriveAllowlist();
const { isValidDriveId, isStaticallyAllowed } = await import('../functions/_lib/drive-proxy.js');
const { onRequestGet: fileGet } = await import('../functions/api/drive/file/[id].js');

function withMockFetch(impl, fn) {
  const original = globalThis.fetch;
  globalThis.fetch = impl;
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      globalThis.fetch = original;
    });
}

test('youtube-links helpers parse YouTube URLs, clean labels, and build proxy URLs', () => {
  const vid = parseYouTubeUrl('https://www.youtube.com/watch?v=-2SI_B9346U');
  assert.deepEqual(vid, {
    kind: 'video',
    id: '-2SI_B9346U',
    originUrl: 'https://www.youtube.com/watch?v=-2SI_B9346U',
  });

  const short = parseYouTubeUrl('https://youtu.be/abcDEF12345?t=12');
  assert.equal(short.kind, 'video');
  assert.equal(short.id, 'abcDEF12345');

  const embed = parseYouTubeUrl('https://www.youtube.com/embed/xyz789_-ABC');
  assert.equal(embed.kind, 'video');
  assert.equal(embed.id, 'xyz789_-ABC');

  const pl = parseYouTubeUrl('https://www.youtube.com/playlist?list=PLLFRYpO3Y0n4hcVR1C-VFf8ksqjtuFZZG');
  assert.equal(pl.kind, 'playlist');
  assert.equal(pl.id, 'PLLFRYpO3Y0n4hcVR1C-VFf8ksqjtuFZZG');
  assert.equal(pl.videoId, null);

  const both = parseYouTubeUrl('https://www.youtube.com/watch?v=abcDEF12345&list=PLLFRYpO3Y0n4hcVR1C-VFf8ksqjtuFZZG');
  assert.equal(both.kind, 'playlist');
  assert.equal(both.id, 'PLLFRYpO3Y0n4hcVR1C-VFf8ksqjtuFZZG');
  assert.equal(both.videoId, 'abcDEF12345');

  assert.equal(
    parseYouTubeUrl('https://www.youtube.com/channel/UCQKTBlfmDRoqjmdLltkcA-A/playlists'),
    null,
  );
  assert.equal(parseYouTubeUrl('https://drive.google.com/file/d/1U1uwlPF5MLocG2JbfBW0GzgV01_8dXax/view'), null);

  assert.equal(isGenericYouTubeLabel('前往 YouTube 观看视频'), true);
  assert.equal(isGenericYouTubeLabel('YouTube播放列表'), true);
  assert.equal(isGenericYouTubeLabel('般若品易解句释'), false);

  assert.equal(cleanYouTubeLabel('前往 YouTube 观看视频', '净水如意宝 47'), '净水如意宝 47');
  assert.equal(cleanYouTubeLabel('YouTube：观音念修系列', 'fallback'), '观音念修系列');
  assert.equal(cleanYouTubeLabel('YouTube Playlist, 广论上士道', 'fallback'), '广论上士道');

  const urls = buildYouTubeVideoProxyUrls({ fileId: '1AbCdEfGhIjKlMnOpQr', filename: '01_第一讲 [abc].mp4' });
  assert.match(urls.proxyUrl, /^\/api\/drive\/file\/1AbCdEfGhIjKlMnOpQr\?name=/);
  assert.match(urls.downloadUrl, /download=1/);
  assert.equal(urls.downloadFilename, '01_第一讲 [abc].mp4');
  assert.equal(
    buildYouTubePlaylistJsonUrl('PLLFRYpO3Y0n4hcVR1C-VFf8ksqjtuFZZG'),
    '/data/yt-playlists/PLLFRYpO3Y0n4hcVR1C-VFf8ksqjtuFZZG.json',
  );
});

test('youtube-drive-map.json integrity and special playlist rules hold', () => {
  const map = loadYouTubeDriveMap();
  const videoEntries = Object.entries(map.videos);
  const playlistEntries = Object.entries(map.playlists);

  assert.ok(videoEntries.length >= 492, `Expected >= 492 videos, got ${videoEntries.length}`);
  assert.ok(playlistEntries.length >= 48, `Expected >= 48 playlists, got ${playlistEntries.length}`);

  for (const [vid, entry] of videoEntries) {
    assert.ok(vid.length >= 6);
    assert.ok(isValidDriveId(entry.fileId), `Invalid video fileId for ${vid}: ${entry.fileId}`);
    assert.ok(entry.filename && entry.title);
  }

  for (const [lid, pl] of playlistEntries) {
    assert.ok(lid.length >= 6);
    assert.ok(isValidDriveId(pl.folderId), `Invalid playlist folderId for ${lid}: ${pl.folderId}`);
    assert.ok(Array.isArray(pl.items) && pl.items.length > 0, `Empty playlist ${lid}`);
    for (const item of pl.items) {
      assert.ok(isValidDriveId(item.fileId), `Invalid item fileId in ${lid}: ${item.fileId}`);
    }
  }

  // Mixed folder: 呼唤观世音 must keep only 7 numbered playlist episodes
  assert.equal(map.playlists['PLLFRYpO3Y0n4me9PHGhqJOUF8wg-MSZP6'].items.length, 7);

  // Parent fallback: 中观四百论 has 69 items naturally sorted 第1讲..第69讲
  const fourHundred = map.playlists['PLLFRYpO3Y0n5PhGwNfN7ZEV5UrAcPq_vw'].items;
  assert.equal(fourHundred.length, 69);
  assert.match(fourHundred[0].title, /第1讲/);
  assert.match(fourHundred[1].title, /第2讲/);
  assert.match(fourHundred[9].title, /第10讲/);
  assert.match(fourHundred[68].title, /第69讲/);

  // Single-child resolution: 观经四帖疏 has 29 items (not the 1 unrelated file in parent)
  assert.equal(map.playlists['PLLFRYpO3Y0n6bm6NnuDB2v_TW-YT0LqQR'].items.length, 29);

  // 净土圣贤录公案小视频
  assert.equal(map.playlists['PLLFRYpO3Y0n6Y7YMzI8r2pb1FNhSkujhY'].items.length, 245);
});

test('buildDriveAllowlist authorizes mapped YouTube archive Drive IDs in /api/drive/file/[id]', async () => {
  const map = loadYouTubeDriveMap();
  const sampleVideo = map.videos['-2SI_B9346U'];
  assert.ok(sampleVideo, 'Expected standalone video -2SI_B9346U in map');
  assert.ok(allowlistStats.files >= 1372);
  assert.equal(isStaticallyAllowed('file', sampleVideo.fileId), true);
  assert.equal(
    isStaticallyAllowed('folder', map.playlists['PLLFRYpO3Y0n4hcVR1C-VFf8ksqjtuFZZG'].folderId),
    true,
  );

  await withMockFetch(
    async () =>
      new Response('MP4BYTES', {
        status: 206,
        headers: {
          'Content-Type': 'video/mp4',
          'Content-Range': 'bytes 0-7/100',
          'Content-Length': '8',
        },
      }),
    async () => {
      const req = new Request(
        `https://xmwk.benlaishi.com/api/drive/file/${sampleVideo.fileId}?name=${encodeURIComponent(sampleVideo.filename)}`,
        { headers: { Range: 'bytes=0-7' } },
      );
      const resp = await fileGet({ request: req, env: {}, params: { id: sampleVideo.fileId } });
      assert.equal(resp.status, 206);
      assert.equal(resp.headers.get('Content-Type'), 'video/mp4');
      assert.equal(await resp.text(), 'MP4BYTES');
    },
  );
});
