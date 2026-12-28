// Cloudflare Pages Function: GET/HEAD /api/drive/doc/[type]/[id]
// Exports Google Docs / Slides / Sheets as PDF or Office formats, falling back to
// raw Drive file streaming for uploaded Office files (e.g. .pptx) that reject export.
import {
  isValidDriveId,
  isBlockedHotlink,
  isAuthorized,
  fetchWithSafeRedirects,
  fetchDriveFileStream,
  buildProxiedFileResponse,
  jsonError,
} from '../../../../_lib/drive-proxy.js';

const ALLOWED_FORMATS = {
  presentation: new Set(['pdf', 'pptx']),
  document: new Set(['pdf', 'docx', 'txt']),
  spreadsheets: new Set(['pdf', 'xlsx', 'csv']),
};

function buildExportUrl(docType, id, format) {
  if (docType === 'presentation') {
    return `https://docs.google.com/presentation/d/${encodeURIComponent(id)}/export/${encodeURIComponent(format)}`;
  }
  return `https://docs.google.com/${encodeURIComponent(docType)}/d/${encodeURIComponent(id)}/export?format=${encodeURIComponent(format)}`;
}

async function handleDocRequest(context, isHead) {
  const { request, env, params } = context;
  const docType = String(params?.type || '').toLowerCase();
  const id = String(params?.id || '');
  const allowedSet = ALLOWED_FORMATS[docType];
  if (!allowedSet || !isValidDriveId(id)) {
    return jsonError('无效的 Google 在线文档参数', 400);
  }
  if (isBlockedHotlink(request)) {
    return jsonError('禁止跨站盗链访问该文档', 403);
  }

  const url = new URL(request.url);
  if (!(await isAuthorized(env, `doc:${docType}`, id, url.searchParams))) {
    return jsonError('未授权访问该在线文档', 403);
  }

  const rawFormat = (url.searchParams.get('format') || 'pdf').toLowerCase();
  if (!allowedSet.has(rawFormat)) {
    return jsonError(`不支持的导出格式: ${rawFormat}`, 400);
  }

  const requestedName = url.searchParams.get('name') || '';
  const forceDownload = url.searchParams.get('download') === '1';
  const range = isHead ? 'bytes=0-0' : request.headers.get('Range');
  const ifRange = isHead ? null : request.headers.get('If-Range');

  try {
    const exportUrl = buildExportUrl(docType, id, rawFormat);
    const forwardHeaders = {};
    if (range) forwardHeaders.Range = range;
    if (ifRange) forwardHeaders['If-Range'] = ifRange;

    const { response: exportResp } = await fetchWithSafeRedirects(exportUrl, forwardHeaders);
    const ct = (exportResp.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();

    if (exportResp.status < 400 && ct !== 'text/html') {
      return await buildProxiedFileResponse({
        upstream: exportResp,
        requestedName,
        forceDownload,
        isHead,
        forcedExt: rawFormat,
      });
    }

    try {
      await exportResp.body?.cancel();
    } catch {
      // ignore cancel errors
    }

    // Fallback for uploaded Office files (.pptx/.docx/.xlsx) embedded via docs.google.com
    const fallback = await fetchDriveFileStream(id, { range, ifRange, env });
    if (fallback.error) {
      return jsonError(fallback.error.message, fallback.error.status);
    }
    return await buildProxiedFileResponse({
      upstream: fallback.response,
      requestedName,
      forceDownload,
      isHead,
    });
  } catch (err) {
    console.error('drive doc proxy error:', docType, id, err?.message || err);
    return jsonError('在线文档代理暂时不可用，请稍后重试或点击原链', 502);
  }
}

export async function onRequestGet(context) {
  return handleDocRequest(context, false);
}

export async function onRequestHead(context) {
  return handleDocRequest(context, true);
}
