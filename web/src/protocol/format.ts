const byteUnits = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB', 'EiB'];
const decimalByteUnits = ['B', 'kB', 'MB', 'GB', 'TB', 'PB', 'EB'];
const durationUnits = [
  [86_400, 'd'],
  [3_600, 'h'],
  [60, 'm'],
  [1, 's'],
] as const;

export function formatBytes(
  bytes: number,
  system: 'binary' | 'decimal' = 'binary',
): string {
  if (!Number.isFinite(bytes)) return 'Unavailable';
  const units = system === 'decimal' ? decimalByteUnits : byteUnits;
  const base = system === 'decimal' ? 1000 : 1024;
  let value = bytes;
  let unit = 0;
  while (Math.abs(value) >= base && unit < units.length - 1) {
    value /= base;
    unit++;
  }
  return `${Number(value.toFixed(unit === 0 ? 0 : 1))} ${units[unit]}`;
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

const uptimeLabels = { d: 'day', h: 'hour', m: 'minute', s: 'second' } as const;

export function formatUptimeLabel(seconds: number): string {
  return formatUptime(seconds).split(' ').slice(0, 2).map(function label(part) {
    const unit = uptimeLabels[part.at(-1) as keyof typeof uptimeLabels];
    if (!unit) return part;
    const quantity = Number(part.slice(0, -1));
    return `${quantity} ${unit}${quantity === 1 ? '' : 's'}`;
  }).join(', ');
}

export function formatLogTime(atMs: number): string {
  const date = new Date(atMs);
  return Number.isFinite(date.getTime())
    ? date.toLocaleTimeString(undefined, {
      timeStyle: 'medium',
      hourCycle: 'h23',
    })
    : 'Unavailable';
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
