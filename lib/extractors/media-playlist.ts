import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { detectPlatform, parseNativeTrackUrl, parseSourceUrl, platformLabels, type Platform, type RawSong } from './detector';

const execFileAsync = promisify(execFile);
export const ytDlpPath = process.env.YTDLP_PATH || (process.platform === 'win32' ? '.\\yt-dlp.exe' : 'yt-dlp');

type Entry = {
  id?: string;
  title?: string;
  artist?: string;
  uploader?: string;
  channel?: string;
  thumbnail?: string;
  thumbnails?: { url?: string }[];
  duration?: number;
  url?: string;
  webpage_url?: string;
  availability?: string;
};

function readableSlug(value: string) {
  return decodeURIComponent(value).replace(/[-_]+/g, ' ');
}

const nativeExtractors = 'soundcloud,soundcloud:set,soundcloud:playlist,bandcamp,bandcamp:album,mixcloud,mixcloud:playlist';

async function expandSoundCloudLink(url: URL, signal: AbortSignal) {
  const response = await fetch(url, { redirect: 'manual', signal });
  await response.body?.cancel();
  const location = response.headers.get('location');
  if (!location || response.status < 300 || response.status >= 400) {
    throw new Error('Could not open the SoundCloud share link. Paste the full playlist link.');
  }
  const target = new URL(location, url);
  if (target.hostname === 'on.soundcloud.com' || detectPlatform(target.href) !== 'soundcloud') {
    throw new Error('The SoundCloud share link must lead to a playlist.');
  }
  return target;
}

export async function extractMediaPlaylist(value: string, platform: Platform, requestSignal?: AbortSignal): Promise<RawSong[]> {
  const timeout = AbortSignal.timeout(40_000);
  const signal = requestSignal ? AbortSignal.any([timeout, requestSignal]) : timeout;
  let url = parseSourceUrl(value);
  url.protocol = 'https:';
  if (url.hostname === 'on.soundcloud.com') url = await expandSoundCloudLink(url, signal);

  const youtube = platform === 'youtube' || platform === 'youtube-music';
  if (youtube) {
    const playlist = new URL('https://www.youtube.com/playlist');
    playlist.searchParams.set('list', url.searchParams.get('list')!);
    url = playlist;
  } else {
    url.search = '';
    url.hash = '';
  }

  let playlist: Entry & { entries?: (Entry | null)[] };
  try {
    const { stdout } = await execFileAsync(ytDlpPath, [
      '--ignore-config', '--flat-playlist', '--dump-single-json', '--no-warnings',
      '--socket-timeout', '10', '--retries', '1', '--extractor-retries', '1',
      '--ies', youtube ? 'youtube:tab,youtube' : nativeExtractors, '--', url.href,
    ], { signal, maxBuffer: 32 * 1024 * 1024, windowsHide: true });
    playlist = JSON.parse(stdout);
  } catch (error) {
    if (requestSignal?.aborted) throw error;
    throw new Error(`Could not read the ${platformLabels[platform]} playlist. Check that it is public and try again.`);
  }

  const songs: RawSong[] = [];
  for (const entry of playlist.entries ?? []) {
    if (!entry || ['private', 'premium_only', 'subscriber_only', 'needs_auth'].includes(entry.availability ?? '')) continue;
    let sourceTrackUrl: string | undefined;
    let titleFromUrl: string | undefined;
    let artistFromUrl: string | undefined;
    if (youtube) {
      if (!entry.id || !/^[\w-]{11}$/.test(entry.id) || !entry.title || /^(\[)?(private|deleted) video(\])?$/i.test(entry.title)) continue;
    } else {
      try {
        const track = parseNativeTrackUrl(entry.webpage_url ?? entry.url ?? '');
        sourceTrackUrl = track.href;
        const [, account, trackName] = track.pathname.split('/');
        titleFromUrl = readableSlug(trackName);
        artistFromUrl = readableSlug(platform === 'bandcamp' ? track.hostname.split('.')[0] : account);
      } catch {
        continue;
      }
    }
    songs.push({
      title: entry.title || titleFromUrl || 'Untitled track',
      artist: entry.artist || entry.uploader || entry.channel || artistFromUrl || playlist.uploader || 'Unknown artist',
      albumArt: entry.thumbnail ?? entry.thumbnails?.at(-1)?.url ?? playlist.thumbnail,
      durationMs: typeof entry.duration === 'number' ? Math.round(entry.duration * 1000) : undefined,
      youtubeVideoId: youtube ? entry.id : undefined,
      sourceTrackUrl,
    });
  }
  return songs;
}
