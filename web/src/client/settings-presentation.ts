import type { Setting, SettingValue } from '../protocol/types.ts';
import type { SettingsDiff } from './settings.ts';

const sectionLabels: Readonly<Record<string, string>> = {
  admin: 'Admin',
  delayedevents: 'Delayed events',
  e2ee: 'End-to-end encryption',
  lanhttps: 'LAN HTTPS',
  matrixrtc: 'MatrixRTC',
  openid: 'OpenID',
  slidingsync: 'Sliding sync',
  turn: 'TURN',
  uia: 'Interactive authentication',
  wellknown: 'Well-known',
};

export function sectionLabel(section: string): string {
  return sectionLabels[section] ?? section[0].toUpperCase() + section.slice(1);
}

const settingLabels: Readonly<Record<string, string>> = {
  'admin.http.bind': 'Admin listener address',
  'admin.http.origins': 'Admin listener origins',
  'admin.http.port': 'Admin listener port',
  'admin.users': 'Admin users',
  'media.cache.maxbytes': 'Cache limit',
  'media.cache.remote.maxbytes': 'Remote-original cache limit',
  'media.cache.thumbnail.maxbytes': 'Thumbnail cache limit',
  'media.maxbytes': 'Upload limit',
  'media.root': 'Media folder',
  'media.thumbnailworkers': 'Thumbnail workers',
  'server.name': 'Homeserver name',
  'server.port': 'Matrix listener port',
  'server.role': 'Server role',
  'turn.password': 'Password',
  'turn.secret': 'Shared secret',
  'turn.ttl': 'Credential lifetime',
  'turn.uris': 'TURN URIs',
  'turn.username': 'Username',
};

const featured = [
  'media.cache.maxbytes',
  'media.maxbytes',
  'media.thumbnailworkers',
  'media.root',
  'turn.secret',
  'turn.password',
];

export function featuredSettings(settings: Setting[]): Setting[] {
  function priority(key: string) {
    const index = featured.indexOf(key);
    return index < 0 ? featured.length : index;
  }
  return settings.toSorted((a, b) => priority(a.key) - priority(b.key));
}

export function settingLabel(setting: Setting): string {
  return settingLabels[setting.key] ??
    setting.description.split(';', 1)[0].replace(/\.$/, '');
}

export function formatSettingValue(value: SettingValue | null): string {
  if (value === null) return 'Hidden';
  if (typeof value === 'boolean') return value ? 'On' : 'Off';
  return typeof value === 'number' ? String(value) : JSON.stringify(value);
}

export function formatSettingEdit(edit: SettingsDiff): string {
  switch (edit.action) {
    case 'replace-secret':
      return 'Replace secret';
    case 'clear-secret':
      return 'Clear secret';
    case 'reset':
      return 'Reset to default';
    case 'set':
      return `Set to ${formatSettingValue(edit.value)}`;
  }
}

export function zeroMeansUnlimited(setting: Setting): boolean {
  return setting.unit === 'bytes' && /0 is unlimited/.test(setting.description);
}
