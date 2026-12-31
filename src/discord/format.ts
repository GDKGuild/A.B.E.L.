export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) {
    return '00:00';
  }
  const totalSeconds = Math.floor(ms / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  const pad = (n: number): string => String(n).padStart(2, '0');
  if (hours > 0) {
    return `${hours}:${pad(minutes)}:${pad(seconds)}`;
  }
  return `${pad(minutes)}:${pad(seconds)}`;
}

export function parseTimestampToMs(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  if (/^\d+$/.test(trimmed)) {
    const seconds = Number.parseInt(trimmed, 10);
    return Number.isSafeInteger(seconds) && seconds >= 0 ? seconds * 1000 : null;
  }

  const parts = trimmed.split(':');
  if (parts.length < 2 || parts.length > 3) return null;

  const numbers: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,2}$/.test(part)) return null;
    numbers.push(Number.parseInt(part, 10));
  }

  if (numbers.length === 2) {
    const [minutes, seconds] = numbers;
    if (minutes === undefined || seconds === undefined || seconds >= 60) return null;
    return (minutes * 60 + seconds) * 1000;
  }

  const [hours, minutes, seconds] = numbers;
  if (
    hours === undefined ||
    minutes === undefined ||
    seconds === undefined ||
    minutes >= 60 ||
    seconds >= 60
  ) {
    return null;
  }
  return (hours * 3600 + minutes * 60 + seconds) * 1000;
}

export function buildProgressBar(positionMs: number, durationMs: number, width = 14): string {
  if (durationMs <= 0) {
    return '─'.repeat(width);
  }
  const ratio = Math.max(0, Math.min(1, positionMs / durationMs));
  const index = Math.min(width - 1, Math.floor(ratio * width));
  return `${'▬'.repeat(index)}●${'─'.repeat(Math.max(0, width - index - 1))}`;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  return `${value.toFixed(unitIndex === 0 ? 0 : 1)} ${units[unitIndex]}`;
}

/** Joins as many whole lines as fit in `maxLength`, noting how many were left out. */
export function joinLinesWithin(lines: string[], maxLength: number): string {
  const full = lines.join('\n');
  if (full.length <= maxLength) return full;

  const kept: string[] = [];
  let length = 0;
  for (const line of lines) {
    const suffix = `…and ${lines.length - kept.length} more`;
    if (length + line.length + 1 + suffix.length > maxLength) break;
    kept.push(line);
    length += line.length + 1;
  }
  return [...kept, `…and ${lines.length - kept.length} more`].join('\n');
}

export function truncate(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  if (maxLength <= 1) return text.slice(0, maxLength);
  return `${text.slice(0, maxLength - 1)}…`;
}
