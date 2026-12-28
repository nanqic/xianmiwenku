// Cloudflare Pages Function: GET /api/drive/folder/[id]
// Lists children of a public Google Drive folder and signs child proxy URLs.
import {
  isValidDriveId,
  isBlockedHotlink,
  isAuthorized,
  fetchDriveFolderItems,
  jsonError,
} from '../../../_lib/drive-proxy.js';

export async function onRequestGet(context) {
  const { request, env, params } = context;
  const id = String(params?.id || '');
  if (!isValidDriveId(id)) {
    return jsonError('无效的 Google Drive 文件夹 ID', 400);
  }
  if (isBlockedHotlink(request)) {
    return jsonError('禁止跨站盗链访问该目录', 403);
  }

  const url = new URL(request.url);
  if (!(await isAuthorized(env, 'folder', id, url.searchParams))) {
    return jsonError('未授权访问该网盘目录', 403);
  }

  try {
    const result = await fetchDriveFolderItems(id, { env });
    if (result.error) {
      return jsonError(result.error.message, result.error.status);
    }
    return new Response(
      JSON.stringify({ id, count: result.items.length, items: result.items }),
      {
        status: 200,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'private, max-age=300',
          'X-Content-Type-Options': 'nosniff',
        },
      },
    );
  } catch (err) {
    console.error('drive folder proxy error:', id, err?.message || err);
    return jsonError('读取网盘目录失败，请稍后重试或点击原链', 502);
  }
}
