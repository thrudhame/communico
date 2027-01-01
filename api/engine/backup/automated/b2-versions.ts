import { SaxesParser } from 'saxes';

type B2Version = {
  id: string;
  latest: boolean;
  marker: boolean;
};

type Capture = { fields: Map<string, string>; name: string; text: string };

export function requireB2VersionId(id: string | null | undefined): string {
  // "null" denotes an unversioned object. A joined header is ambiguous.
  if (!id || id === 'null' || !/^[A-Za-z0-9_./+=-]+$/.test(id)) {
    throw new Error('invalid B2 version ID');
  }
  return id;
}

function invalidListing(): never {
  throw new Error('invalid B2 version listing');
}

function flag(value: string | undefined): boolean {
  if (value !== 'true' && value !== 'false') invalidListing();
  return value === 'true';
}

// The exact key sorts before every longer key with this prefix. Two entries
// suffice to distinguish one version from a collision, even on a full page.
export function parseB2Versions(xml: string, key: string): B2Version[] {
  const matches: B2Version[] = [];
  const page = new Map<string, string>();
  let entry: Map<string, string> | undefined;
  let capture: Capture | undefined;
  let count = 0;
  let depth = 0;
  let namespace = '';
  const parser = new SaxesParser({ xmlns: true });
  parser.on('error', invalidListing);
  parser.on('doctype', invalidListing);
  parser.on('opentag', ({ local, uri }) => {
    depth++;
    if (depth === 1) {
      if (
        local !== 'ListVersionsResult' ||
        (uri && uri !== 'http://s3.amazonaws.com/doc/2006-03-01/')
      ) invalidListing();
      namespace = uri;
      return;
    }
    if (capture || uri !== namespace) invalidListing();
    if (local === 'Version' || local === 'DeleteMarker') {
      if (depth !== 2 || ++count > 2) invalidListing();
      entry = new Map();
      return;
    }
    if (['Key', 'VersionId', 'IsLatest'].includes(local)) {
      if (depth !== 3 || !entry) invalidListing();
      capture = { fields: entry, name: local, text: '' };
    } else if (depth === 2) {
      if (
        ![
          'Name',
          'Prefix',
          'Delimiter',
          'EncodingType',
          'MaxKeys',
          'IsTruncated',
          'KeyMarker',
          'VersionIdMarker',
          'NextKeyMarker',
          'NextVersionIdMarker',
        ].includes(local)
      ) invalidListing();
      capture = { fields: page, name: local, text: '' };
    }
  });
  function text(value: string) {
    if (capture) capture.text += value;
    else if (depth <= 2 && value.trim()) invalidListing();
  }
  parser.on('text', text);
  parser.on('cdata', text);
  parser.on('closetag', ({ local }) => {
    if (capture) {
      const { fields, name, text } = capture;
      if (fields.has(name)) invalidListing();
      fields.set(name, text);
      capture = undefined;
    } else if (entry && depth === 2) {
      const name = entry.get('Key');
      if (!name?.startsWith(key)) invalidListing();
      const id = requireB2VersionId(entry.get('VersionId'));
      const latest = flag(entry.get('IsLatest'));
      if (name === key) {
        matches.push({ id, latest, marker: local === 'DeleteMarker' });
      }
      entry = undefined;
    }
    depth--;
  });
  parser.write(xml).close();
  const truncated = flag(page.get('IsTruncated'));
  const next = page.get('NextKeyMarker') || page.get('NextVersionIdMarker');
  if (
    (truncated && count !== 2) ||
    (!truncated && next) ||
    (page.has('Prefix') && page.get('Prefix') !== key) ||
    (page.has('MaxKeys') && page.get('MaxKeys') !== '2') ||
    page.get('Delimiter') || page.get('EncodingType') ||
    page.get('KeyMarker') || page.get('VersionIdMarker')
  ) invalidListing();
  return matches;
}
