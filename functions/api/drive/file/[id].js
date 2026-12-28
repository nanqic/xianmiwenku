// Cloudflare Pages Function: GET/HEAD /api/drive/file/[id]
// Streams public Google Drive audio, video, PDF, image, and document files with Range support.
import {
  isValidDriveId,
  isBlockedHotlink,
  isAuthorized,
  fetchDriveFileStream,
  buildProxiedFileResponse,
  jsonError,
} from '../../../_lib/drive-proxy.js';

async function handleFileRequest(context, isHead) {
  const { request, env, params } = context;
  const id = String(params?.id || '');
  if (!isValidDriveId(id)) {
    return jsonError('无效的 Google Drive 文件 ID', 400);
  }
  if (isBlockedHotlink(request)) {
    return jsonError('禁止跨站盗链访问该资源', 403);
  }

  const url = new URL(request.url);
  if (!(await isAuthorized(env, 'file', id, url.searchParams))) {
    return jsonError('未授权访问该网盘文件', 403);
  }

  const requestedName = url.searchParams.get('name') || '';
  const forceDownload = url.searchParams.get('download') === '1';
  const range = isHead ? 'bytes=0-0' : request.headers.get('Range');
  const ifRange = isHead ? null : request.headers.get('If-Range');

  try {
    const result = await fetchDriveFileStream(id, { range, ifRange, env });
    if (result.error) {
      return jsonError(result.error.message, result.error.status);
    }
    return await buildProxiedFileResponse({
      upstream: result.response,
      requestedName,
      forceDownload,
      isHead,
    });
  } catch (err) {
    console.error('drive file proxy error:', id, err?.message || err);
    return jsonError('网盘文件代理暂时不可用，请稍后重试或点击原链', 502);
  }
}

export async function onRequestGet(context) {
  return handleFileRequest(context, false);
}

export async function onRequestHead(context) {
  return handleFileRequest(context, true);
}
