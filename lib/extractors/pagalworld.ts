import { parse } from 'himalaya';
import { parseSourceUrl, type RawSong } from './detector';

type HtmlNode = {
  tagName?: string;
  content?: string;
  attributes?: { key: string; value: string }[];
  children?: HtmlNode[];
};

function attribute(node: HtmlNode, name: string) {
  return node.attributes?.find(item => item.key === name)?.value ?? '';
}

function hasClass(node: HtmlNode, name: string) {
  return attribute(node, 'class').split(/\s+/).includes(name);
}

function* descendants(nodes: HtmlNode[]): Generator<HtmlNode> {
  for (const node of nodes) {
    yield node;
    if (node.children) yield* descendants(node.children);
  }
}

function nodeText(node?: HtmlNode): string {
  if (!node) return '';
  return node.tagName ? (node.children ?? []).map(nodeText).join('') : node.content ?? '';
}

function decodeText(value: string) {
  const entities: Record<string, string> = { amp: '&', quot: '"', apos: "'", nbsp: ' ', lt: '<', gt: '>', rsquo: '’', ndash: '–', mdash: '—' };
  return value.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, entity: string) => {
    if (!entity.startsWith('#')) return entities[entity] ?? match;
    const point = /^#x/i.test(entity) ? parseInt(entity.slice(2), 16) : Number(entity.slice(1));
    return point > 0 && point <= 0x10ffff ? String.fromCodePoint(point) : match;
  }).replace(/\s+/g, ' ').trim();
}

export async function extractPagalworld(value: string, requestSignal?: AbortSignal): Promise<RawSong[]> {
  const input = parseSourceUrl(value);
  const url = new URL(input.pathname.replace(/\/?$/, '/'), 'https://pagalworld.is');
  const timeout = AbortSignal.timeout(15_000);
  const signal = requestSignal ? AbortSignal.any([timeout, requestSignal]) : timeout;
  const response = await fetch(url, { redirect: 'error', signal });
  if (!response.ok) throw new Error(`Pagalworld returned HTTP ${response.status}.`);

  const nodes = [...descendants(parse(await response.text()) as HtmlNode[])];
  const image = nodes.find(node => attribute(node, 'property') === 'og:image');
  const imageUrl = attribute(image ?? {}, 'content').replace(/^http:/, 'https:');
  const albumArt = imageUrl.startsWith('https://') ? imageUrl : undefined;
  if (url.pathname.startsWith('/song/')) {
    const title = decodeText(nodeText(nodes.find(node => node.tagName === 'h1'))).replace(/\s+(?:MP3\s+)?Song Download$/i, '');
    const artist = decodeText(nodeText(nodes.find(node => node.tagName === 'singer')));
    return title ? [{ title, artist: artist || 'Unknown artist', albumArt }] : [];
  }

  const trackList = nodes.find(node => node.tagName === 'ul' && hasClass(node, 'wlist'));
  const songs: RawSong[] = [];
  for (const row of trackList?.children ?? []) {
    if (row.tagName !== 'li') continue;
    const elements = [...descendants(row.children ?? [])];
    const link = elements.find(node => node.tagName === 'a' && /\/song\//.test(attribute(node, 'href')));
    const title = decodeText(nodeText(link));
    const artist = decodeText(nodeText(elements.find(node => hasClass(node, 'singer'))));
    if (title) songs.push({ title, artist: artist || 'Unknown artist', albumArt });
  }
  return songs;
}
