import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { isHost, parseNativeTrackUrl } from '@/lib/extractors/detector';
import { ytDlpPath } from '@/lib/extractors/media-playlist';

export const runtime = 'nodejs';

export async function GET(request: Request) {
  let url: URL;
  try {
    url = parseNativeTrackUrl(new URL(request.url).searchParams.get('url') ?? '');
  } catch {
    return new Response('Invalid source track link.', { status: 400 });
  }

  const extractor = isHost(url.hostname, 'soundcloud.com') ? 'soundcloud'
    : isHost(url.hostname, 'bandcamp.com') ? 'bandcamp' : 'mixcloud';
  const controller = new AbortController();
  const cancel = () => controller.abort();
  const signal = AbortSignal.any([request.signal, controller.signal]);
  if (signal.aborted) return new Response(null, { status: 408 });

  const ffmpeg = process.env.FFMPEG_PATH || 'ffmpeg';
  const binary = /[\\/]/.test(ytDlpPath) ? resolve(ytDlpPath) : ytDlpPath;
  const workDir = await mkdtemp(join(tmpdir(), 'musicnoweasy-audio-'));
  const media = spawn(binary, [
    '--ignore-config', '--no-playlist', '--no-warnings', '--no-progress', '--no-part',
    '--socket-timeout', '12', '--retries', '1', '--ies', extractor,
    '--downloader', 'm3u8:ffmpeg',
    ...(process.env.FFMPEG_PATH ? ['--ffmpeg-location', ffmpeg] : []),
    '-f', 'bestaudio/best', '-o', '-', '--', url.href,
  ], { cwd: workDir, signal, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });

  const mp3 = spawn(ffmpeg, [
    '-hide_banner', '-loglevel', 'error', '-i', 'pipe:0',
    '-vn', '-c:a', 'libmp3lame', '-q:a', '2', '-write_xing', '0', '-f', 'mp3', 'pipe:1',
  ], { signal, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });

  function stopOnError(error: NodeJS.ErrnoException) {
    if (error.code !== 'ABORT_ERR' && error.code !== 'EPIPE') cancel();
  }

  media.on('error', stopOnError);
  mp3.on('error', stopOnError);
  mp3.stdin.on('error', stopOnError);
  media.on('close', code => {
    if (code !== 0) cancel();
    void rm(workDir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  });
  const encoding = new Promise<number | null>(resolve => mp3.once('close', resolve));
  mp3.on('close', () => { if (media.exitCode === null) media.kill(); });
  media.stdout.pipe(mp3.stdin);

  const output = mp3.stdout[Symbol.asyncIterator]();
  const startTimeout = setTimeout(cancel, 30_000);
  try {
    const first = await output.next();
    if (first.done || signal.aborted) throw new Error('Audio unavailable.');

    return new Response(new ReadableStream({
      start(stream) {
        stream.enqueue(first.value);
      },
      async pull(stream) {
        try {
          const chunk = await output.next();
          if (signal.aborted) throw new Error('Source audio stream stopped.');
          if (chunk.done) {
            if (await encoding !== 0) throw new Error('Source audio encoding stopped.');
            stream.close();
          } else {
            stream.enqueue(chunk.value);
          }
        } catch (error) {
          cancel();
          stream.error(error);
        }
      },
      cancel,
    }), { headers: { 'Content-Type': 'audio/mpeg', 'Cache-Control': 'no-store' } });
  } catch {
    cancel();
    return new Response('Audio unavailable for this source track.', { status: 502 });
  } finally {
    clearTimeout(startTimeout);
  }
}
