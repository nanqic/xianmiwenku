import type { APIRoute } from 'astro';
import ytMap from '../../../data/youtube-drive-map.json';
import { buildYouTubeVideoProxyUrls } from '../../../utils/youtube-links.mjs';

interface PlaylistItemInput {
  fileId: string;
  videoId?: string;
  filename: string;
  title: string;
}

interface PlaylistInput {
  folderId: string;
  title: string;
  subpath?: string;
  items?: PlaylistItemInput[];
}

export function getStaticPaths() {
  const playlists = ytMap.playlists || {};
  return Object.entries(playlists).map(([listId, playlist]) => ({
    params: { id: listId },
    props: { listId, playlist: playlist as PlaylistInput },
  }));
}

export const GET: APIRoute = ({ props }) => {
  const { listId, playlist } = props as { listId: string; playlist: PlaylistInput };
  const rawItems = Array.isArray(playlist.items) ? playlist.items : [];
  const items = rawItems.map((item, idx) => {
    const urls = buildYouTubeVideoProxyUrls(item);
    return {
      index: idx + 1,
      fileId: item.fileId,
      videoId: item.videoId || '',
      title: item.title,
      filename: item.filename,
      proxyUrl: urls.proxyUrl,
      downloadUrl: urls.downloadUrl,
      youtubeUrl: item.videoId ? `https://www.youtube.com/watch?v=${encodeURIComponent(item.videoId)}` : '',
    };
  });

  const payload = {
    listId,
    title: playlist.title || listId,
    count: items.length,
    originUrl: `https://www.youtube.com/playlist?list=${encodeURIComponent(listId)}`,
    items,
  };

  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
    },
  });
};
