export const platformLabels = {
  spotify: 'Spotify',
  youtube: 'YouTube',
  'youtube-music': 'YouTube Music',
  'apple-music': 'Apple Music',
  soundcloud: 'SoundCloud',
  bandcamp: 'Bandcamp',
  mixcloud: 'Mixcloud',
  pagalworld: 'Pagalworld',
} as const;

export type Platform = keyof typeof platformLabels;

export type RawSong = {
  title: string;
  artist: string;
  albumArt?: string;
  durationMs?: number;
  popularity?: number;
  previewUrl?: string | null;
  youtubeVideoId?: string;
  sourceTrackUrl?: string;
};

export function isHost(hostname: string, domain: string) {
  return hostname === domain || hostname.endsWith('.' + domain);
}

export function parseSourceUrl(value: string) {
  const url = URL.canParse(value) ? new URL(value) : null;
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.port) {
    throw new Error('Paste a full HTTP or HTTPS playlist link.');
  }
  return url;
}

export function detectPlatform(value: string): Platform | 'unknown' {
  const { hostname, searchParams, pathname } = parseSourceUrl(value);
  if (isHost(hostname, 'spotify.com')) {
    if (/\/playlist\/[a-z\d]+(?:\/|$)/i.test(pathname)) return 'spotify';
    throw new Error('Paste a Spotify playlist link.');
  }
  if (isHost(hostname, 'youtube.com') || hostname === 'youtu.be') {
    if (!/^[\w-]+$/.test(searchParams.get('list') ?? '')) {
      throw new Error('Paste a YouTube playlist link containing a list ID.');
    }
    return hostname === 'music.youtube.com' ? 'youtube-music' : 'youtube';
  }
  if (hostname === 'music.apple.com') return 'apple-music';
  if (isHost(hostname, 'soundcloud.com')) {
    if (hostname === 'on.soundcloud.com' && /^\/[\w-]+\/?$/.test(pathname)) return 'soundcloud';
    if (/^\/[^/]+\/sets\/[^/]+\/?$/.test(pathname)) return 'soundcloud';
    throw new Error('Paste a SoundCloud playlist or album link.');
  }
  if (isHost(hostname, 'bandcamp.com')) {
    if (/^\/album\/[^/]+\/?$/.test(pathname)) return 'bandcamp';
    throw new Error('Paste a Bandcamp album link.');
  }
  if (isHost(hostname, 'mixcloud.com')) {
    if (/^\/[^/]+\/playlists\/[^/]+\/?$/.test(pathname)) return 'mixcloud';
    throw new Error('Paste a Mixcloud playlist link.');
  }
  if (hostname === 'pagalworld.is' || hostname === 'www.pagalworld.is') {
    if (/^\/(album|song)\/[^/]+\/?$/.test(pathname)) return 'pagalworld';
    throw new Error('Paste a pagalworld.is album or song link.');
  }
  return 'unknown';
}

export function parseNativeTrackUrl(value: string) {
  const url = parseSourceUrl(value);
  const { hostname, pathname } = url;
  const accountTrack = /^\/[^/]+\/[^/]+\/?$/.test(pathname);
  if (
    (isHost(hostname, 'soundcloud.com') && accountTrack)
    || (isHost(hostname, 'bandcamp.com') && /^\/track\/[^/]+\/?$/.test(pathname))
    || (isHost(hostname, 'mixcloud.com') && accountTrack)
  ) {
    url.protocol = 'https:';
    url.search = '';
    url.hash = '';
    return url;
  }
  throw new Error('Unsupported source track link.');
}
