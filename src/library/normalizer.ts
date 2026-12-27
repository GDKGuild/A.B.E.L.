import path from 'node:path';

const NOISE_BRACKET_PATTERNS: RegExp[] = [
  /\((?:official\s+)?(?:music\s+)?(?:video|audio|lyric(?:s)?(?:\s+video)?|visualizer|mv|hd|hq|4k)\)/gi,
  /\[(?:official\s+)?(?:music\s+)?(?:video|audio|lyric(?:s)?(?:\s+video)?|visualizer|mv|hd|hq|4k)\]/gi,
  /\((?:remaster(?:ed)?(?:\s+\d{4})?|\d{4}\s+remaster(?:ed)?)\)/gi,
  /\[(?:remaster(?:ed)?(?:\s+\d{4})?|\d{4}\s+remaster(?:ed)?)\]/gi,
  /\s+-\s+\d{4}\s+remaster(?:ed)?$/gi,
  /\s+-\s+remaster(?:ed)?$/gi,
];

const VARIANT_PATTERNS: Array<{ tag: string; regex: RegExp }> = [
  { tag: 'live', regex: /\b(?:live(?:\s+at|\s+in|\s+from|\s+version)?|unplugged)\b/i },
  { tag: 'remix', regex: /\b(?:remix|bootleg|vip\s+mix|club\s+mix|rework)\b/i },
  { tag: 'acoustic', regex: /\bacoustic\b/i },
  { tag: 'instrumental', regex: /\binstrumental\b/i },
  { tag: 'karaoke', regex: /\bkaraoke\b/i },
  { tag: 'sped_up', regex: /\b(?:sped\s*up|nightcore|speed\s*up)\b/i },
  { tag: 'slowed', regex: /\b(?:slowed|reverb)\b/i },
  { tag: 'cover', regex: /\bcover\b/i },
  { tag: 'demo', regex: /\bdemo\b/i },
];

export function stripDiacritics(input: string): string {
  return input.normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
}

export function normalizeTrackText(input: string): string {
  let text = stripDiacritics(input).toLowerCase();
  for (const pattern of NOISE_BRACKET_PATTERNS) {
    text = text.replace(pattern, ' ');
  }
  text = text
    .replace(/\b(?:feat\.?|ft\.?|featuring)\b/gi, ' ')
    .replace(/&/g, ' and ')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return text;
}

export function extractPrimaryArtist(artist: string): string {
  const cleaned = artist
    .split(/\s*(?:,|;|\/|\bfeat\.?\b|\bft\.?\b|\bfeaturing\b|&|\bx\b)\s*/i)[0]
    ?.trim();
  return normalizeTrackText(cleaned || artist);
}

export function extractVariantTags(input: string): Set<string> {
  const normalized = stripDiacritics(input).toLowerCase();
  const tags = new Set<string>();
  for (const entry of VARIANT_PATTERNS) {
    if (entry.regex.test(normalized)) {
      tags.add(entry.tag);
    }
  }
  return tags;
}

export function hasVariantConflict(targetTitle: string, candidateTitle: string): boolean {
  const targetTags = extractVariantTags(targetTitle);
  const candidateTags = extractVariantTags(candidateTitle);
  for (const tag of targetTags) {
    if (!candidateTags.has(tag)) return true;
  }
  for (const tag of candidateTags) {
    if (!targetTags.has(tag)) return true;
  }
  return false;
}

export function tokenSimilarity(a: string, b: string): number {
  const normA = normalizeTrackText(a);
  const normB = normalizeTrackText(b);
  if (!normA || !normB) return 0;
  if (normA === normB) return 1;

  const tokensA = new Set(normA.split(' ').filter(Boolean));
  const tokensB = new Set(normB.split(' ').filter(Boolean));
  if (tokensA.size === 0 || tokensB.size === 0) return 0;

  let overlap = 0;
  for (const token of tokensA) {
    if (tokensB.has(token)) {
      overlap += 1;
    }
  }

  const dice = (2 * overlap) / (tokensA.size + tokensB.size);
  if (normA.includes(normB) || normB.includes(normA)) {
    return Math.min(1, Math.max(dice, 0.85));
  }
  return dice;
}

export function parseFilenameFallback(filePath: string): { artist: string; title: string } {
  const rawName = path.basename(filePath, path.extname(filePath)).trim();
  // Remove leading track numbering such as "01 - ", "01. ", "1-02 "
  const withoutTrackNum = rawName.replace(/^(?:\d{1,2}[-.]\d{1,2}|\d{1,3})\s*[-._)]\s*/, '').trim();
  const cleaned = withoutTrackNum || rawName;

  const separatorIndex = cleaned.indexOf(' - ');
  if (separatorIndex > 0) {
    const artist = cleaned.slice(0, separatorIndex).trim();
    const title = cleaned.slice(separatorIndex + 3).trim();
    if (artist && title) {
      return { artist, title };
    }
  }

  return {
    artist: 'Unknown Artist',
    title: cleaned || 'Untitled Track',
  };
}
