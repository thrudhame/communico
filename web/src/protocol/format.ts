const byteUnits = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB', 'EiB'];
const durationUnits = [
  [86_400, 'd'],
  [3_600, 'h'],
  [60, 'm'],
  [1, 's'],
] as const;

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes)) return 'Unavailable';
  let value = bytes;
  let unit = 0;
  while (Math.abs(value) >= 1024 && unit < byteUnits.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${Number(value.toFixed(unit === 0 ? 0 : 1))} ${byteUnits[unit]}`;
}

export function formatDuration(milliseconds: number): string {
  if (!Number.isFinite(milliseconds)) return 'Unavailable';
  const sign = milliseconds < 0 ? '-' : '';
  let seconds = Math.floor(Math.abs(milliseconds) / 1000);
  const parts: string[] = [];
  for (const [size, label] of durationUnits) {
    const amount = Math.floor(seconds / size);
    if (amount) parts.push(`${amount}${label}`);
    seconds %= size;
  }
  return sign + (parts.join(' ') || '0s');
}

export function formatUptime(seconds: number): string {
  return formatDuration(seconds * 1000);
}

export function formatTimestamp(
  atMs: number,
  locale?: string,
  timeZone?: string,
): string {
  if (!Number.isFinite(new Date(atMs).getTime())) return 'Unavailable';
  return new Intl.DateTimeFormat(locale, {
    dateStyle: 'medium',
    timeStyle: 'medium',
    timeZone,
  }).format(atMs);
}
