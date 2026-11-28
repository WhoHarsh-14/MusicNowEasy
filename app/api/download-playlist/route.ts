import { NextRequest } from 'next/server';
import { detectPlatform, platformLabels, type RawSong } from '@/lib/extractors/detector';
import { extractSpotifyPlaylist } from '@/lib/extractors/spotify';
import { extractAppleMusicPlaylist } from '@/lib/extractors/apple-music';
import { extractMediaPlaylist } from '@/lib/extractors/media-playlist';
import { extractPagalworld } from '@/lib/extractors/pagalworld';
import { cobaltResolve, cobaltResolveYouTubeId } from '@/lib/cobalt';
import { db } from '@/lib/db';
import type { Song } from '@/types';

export const runtime = 'nodejs';
export const maxDuration = 60;

// Cobalt batch size — 20 parallel resolves at once
const COBALT_BATCH = 20;

// Cache TTL per platform (ms)
const CACHE_TTL: Record<string, number> = {
  spotify: 6 * 60 * 60 * 1000,        // 6 hours
  youtube: 6 * 60 * 60 * 1000,        // 6 hours
  'youtube-music': 6 * 60 * 60 * 1000,
  'apple-music': 24 * 60 * 60 * 1000, // 24 hours (daily chart updates)
};

export async function GET(req: NextRequest) {
  const urlParam = req.nextUrl.searchParams.get('url')?.trim() ?? '';
  const encoder = new TextEncoder();

  const stream = new ReadableStream({
    async start(controller) {
      const send = (event: object) => {
        try {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
        } catch {}
      };

      try {
        if (!urlParam.trim()) {
          send({ type: 'error', message: 'No URL provided.' });
          return;
        }

        // ── Step 1: Detect platform ───────────────────────────────────────────
        const platform = detectPlatform(urlParam);
        if (platform === 'unknown') {
          send({ type: 'error', message: 'Supported sources: ' + Object.values(platformLabels).join(', ') + '.' });
          return;
        }

        // ── Step 2: Check Supabase cache ─────────────────────────────────────
        const ttl = CACHE_TTL[platform] ?? 6 * 60 * 60 * 1000;
        try {
          const cached = await db.playlistCache.findFirst({
            where: {
              sourceUrl: urlParam,
              createdAt: { gte: new Date(Date.now() - ttl) },
            },
            orderBy: { createdAt: 'desc' },
          });

          if (cached) {
            const cachedSongs = cached.songsJson as Song[];
            send({ type: 'meta', total: cachedSongs.length, platform, fromCache: true });
            for (const song of cachedSongs) {
              send({ type: 'song', song });
            }
            send({ type: 'done' });
            return;
          }
        } catch (dbErr) {
          // Non-fatal — cache miss, proceed with live fetch
          console.warn('[download-playlist] Cache lookup failed:', dbErr);
        }

        // ── Step 3: Extract raw songs from platform ───────────────────────────
        send({ type: 'status', message: 'Fetching playlist...' });
        let rawSongs: RawSong[] = [];

        if (platform === 'spotify') {
          rawSongs = await extractSpotifyPlaylist(urlParam);
        } else if (platform === 'apple-music') {
          rawSongs = await extractAppleMusicPlaylist(urlParam);
        } else if (platform === 'pagalworld') {
          rawSongs = await extractPagalworld(urlParam, req.signal);
        } else {
          rawSongs = await extractMediaPlaylist(urlParam, platform, req.signal);
        }

        if (rawSongs.length === 0) {
          send({ type: 'error', message: 'No songs found in this playlist. Is it public?' });
          return;
        }

        // Deduplicate by title+artist to save Cobalt API calls
        const seen = new Set<string>();
        rawSongs = rawSongs.filter(s => {
          const key = s.sourceTrackUrl ?? s.youtubeVideoId ?? `${s.title}__${s.artist}`.toLowerCase();
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        });

        send({ type: 'meta', total: rawSongs.length, platform, fromCache: false });

        // ── Step 4: Resolve audio URLs in parallel batches ────────────────────
        const resolvedSongs: Song[] = [];

        for (let i = 0; i < rawSongs.length; i += COBALT_BATCH) {
          if (req.signal.aborted) break;

          const batch = rawSongs.slice(i, i + COBALT_BATCH);

          const batchResults = await Promise.allSettled(
            batch.map(async (raw) => {
              const audioUrl = raw.sourceTrackUrl
                ? `/api/source-audio?url=${encodeURIComponent(raw.sourceTrackUrl)}`
                : raw.youtubeVideoId
                  ? await cobaltResolveYouTubeId(raw.youtubeVideoId)
                  : await cobaltResolve({ title: raw.title, artist: raw.artist === 'Unknown artist' ? '' : raw.artist });

              const song: Song = {
                id: crypto.randomUUID(),
                title: raw.title,
                artist: raw.artist,
                albumArt: raw.albumArt ?? '',
                durationMs: raw.durationMs ?? 0,
                popularity: raw.popularity ?? 0,
                previewUrl: raw.previewUrl ?? null,
                audioUrl: audioUrl ?? '', // Empty = unavailable; UI shows badge
              };

              // Push to browser immediately — don't wait for full batch
              send({ type: 'song', song });
              return song;
            })
          );

          for (const result of batchResults) {
            if (result.status === 'fulfilled') {
              resolvedSongs.push(result.value);
            }
          }
        }

        send({ type: 'done' });

        // ── Step 5: Write to Supabase cache (non-blocking) ────────────────────
        if (!req.signal.aborted && resolvedSongs.length > 0) {
          db.playlistCache.create({
            data: {
              sourceUrl: urlParam,
              platform,
              songCount: resolvedSongs.length,
              songsJson: resolvedSongs as any,
            },
          }).catch(err => console.warn('[download-playlist] Cache write failed:', err));
        }

      } catch (err: any) {
        console.error('[download-playlist] Error:', err);
        send({ type: 'error', message: err.message ?? 'Failed to process playlist. Please try again.' });
      } finally {
        try { controller.close(); } catch {}
      }
    },
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
    },
  });
}
