import { canonicalJson } from '#engine/canonical.ts';
import type { CapturedQuery } from '#engine/store/inspect.ts';
import { mediaIssuedBy } from '#engine/media.ts';
import type { ExportRow } from '#engine/tenant/media.ts';
import {
  bad,
  digest,
  exported,
  fingerprint,
  type HomeMediaCopies,
  manifestOf,
  type MediaFact,
  type MediaPull,
  sha256,
  sizeOf,
} from './media-copy.ts';
import type { PageLimits } from './journal.ts';
import { integer, object, text } from './protocol.ts';
import type { ArchiveClaim, ReplayResult } from './restore-log.ts';
import type { CommitCheck } from '#engine/store/commit.ts';

export type RetainedMedia = MediaFact & {
  claim: ArchiveClaim;
  restore: { id: string; digest: string };
};

export function mediaEntryId(kind: MediaFact['kind'], id: string) {
  return `media:${kind}:${id}`;
}

export function retainedMediaMark(offer: RetainedMedia) {
  return sha256(canonicalJson(offer));
}

export function retainedMediaOf(
  raw: unknown,
  origin: string,
  node: string,
): RetainedMedia {
  const { kind, manifest: proposed, claim: scope, restore: entry } = object(
    raw,
  );
  const { archive, oldBinding, retired } = object(scope);
  const { id, digest: originalDigest } = object(entry);
  function mediaId(raw: unknown) {
    const id = text(raw);
    return mediaIssuedBy(id, node) ? id : bad('media ID not issued by source');
  }
  const claim = {
    archive: digest(archive),
    oldBinding: digest(oldBinding),
    retired: text(retired),
  };
  const restore = { id: text(id), digest: digest(originalDigest) };
  let fact: MediaFact;
  if (kind === 'upload') {
    fact = { kind, manifest: manifestOf(proposed, origin, mediaId) };
  } else if (kind === 'reservation') {
    const m = object(proposed);
    if (m.origin !== origin) return bad('wrong media reservation origin');
    fact = {
      kind,
      manifest: {
        origin,
        id: mediaId(m.id),
        owner: text(m.owner),
        created: integer(m.created),
      },
    };
  } else return bad('unknown retained media kind');
  if (restore.id !== mediaEntryId(kind, fact.manifest.id)) {
    return bad('retained media identity differs');
  }
  const offer = { ...fact, claim, restore };
  if (canonicalJson(raw) !== canonicalJson(offer)) {
    return bad('invalid retained media fields');
  }
  return offer;
}

/** Use the native accepted pending row or joined upload/export row, never a
 * mirror or an archive path proposed by the replacement. */
export async function readArchivedMedia(
  db: CapturedQuery,
  origin: string,
  node: string,
  key: readonly string[],
): Promise<{ fact: MediaFact; digest: string } | null> {
  const [kind, id] = key;
  if (key.length !== 2 || !mediaIssuedBy(id, node)) return null;
  if (kind === 'reservation') {
    const [row] = await db.query(
      "SELECT * FROM media WHERE media_id=? AND state='pending'",
      [id],
    );
    return row
      ? {
        fact: {
          kind,
          manifest: {
            origin,
            id,
            owner: String(row.localpart),
            created: Number(row.created_ms),
          },
        },
        digest: sha256(JSON.stringify(row)),
      }
      : null;
  }
  if (kind !== 'upload') return null;
  const [row] = await db.query(
    "SELECT m.*,e.sha256 FROM media m JOIN media_exports e USING(media_id) WHERE m.media_id=? AND e.issuer=? AND m.state='uploaded'",
    [id, node],
  );
  return row
    ? {
      fact: { kind, manifest: exported(row as ExportRow, origin, text) },
      digest: sha256(String(row.sha256)),
    }
    : null;
}

export function mediaOutcome(
  offer: RetainedMedia,
  disposition: ReplayResult['disposition'],
  reason?: string,
): ReplayResult {
  const { origin, id } = offer.manifest;
  return {
    disposition,
    receipt: {
      mxc: `mxc://${origin}/${id}`,
      fingerprint: retainedMediaMark(offer),
      ...(reason === undefined ? {} : { reason }),
    },
  };
}

/** The ordinary and retained scans have independent obligations. */
export async function reconcileMediaCopies(
  ordinary: () => Promise<void>,
  retained: () => Promise<void>,
  failed: (error: unknown) => void,
  signal?: AbortSignal,
) {
  try {
    await ordinary();
  } catch (error) {
    signal?.throwIfAborted();
    failed(error);
  }
  signal?.throwIfAborted();
  await retained();
}

export async function reconcileRetainedMedia(
  copies: HomeMediaCopies,
  server: string,
  node: string,
  pairing: string,
  prove: (
    offer: RetainedMedia,
  ) => Promise<{ proved: boolean; admit: CommitCheck }>,
  pull: MediaPull,
  limits: PageLimits,
  failed: (error: unknown) => void,
  signal?: AbortSignal,
) {
  let after = '';
  for (;;) {
    signal?.throwIfAborted();
    const pageLimits = { maxItems: limits.maxItems, maxBytes: limits.maxBytes };
    const { manifests } = await pull('media-manifests', {
      after,
      ...pageLimits,
      retained: true,
    }, signal);
    if (
      !Array.isArray(manifests) || manifests.length > pageLimits.maxItems ||
      sizeOf(manifests) > pageLimits.maxBytes
    ) {
      return bad('invalid retained media manifest page');
    }
    if (!manifests.length) return;
    for (const raw of manifests) {
      const offer = retainedMediaOf(raw, server, node);
      const { manifest: m } = offer;
      if (m.id <= after) return bad('unordered retained media manifest page');
      after = m.id;
      try {
        const mark = retainedMediaMark(offer);
        const { proved, admit } = await prove(offer);
        const owner = {
          pairing,
          mark,
          admit,
          outcome: (
            disposition: ReplayResult['disposition'],
            reason?: string,
          ) => mediaOutcome(offer, disposition, reason),
        };
        let result = await copies.compareRetained(offer, owner, proved);
        const identity = {
          id: m.id,
          fingerprint: mark,
          retained: offer.restore.id,
        };
        if (result === null && offer.kind === 'upload') {
          const nativeMark = fingerprint(offer.manifest);
          result = await copies.copy(
            offer.manifest,
            nativeMark,
            async function pullRetainedChunk(route, fields, signal) {
              const requestMaxBytes = typeof fields.maxBytes === 'number'
                ? fields.maxBytes
                : limits.maxBytes;
              const { chunk: raw } = await pull(route, {
                ...fields,
                ...identity,
              }, signal);
              const { retained, ...chunk } = object(raw);
              if (
                retained !== identity.retained ||
                chunk.fingerprint !== mark || sizeOf(raw) > requestMaxBytes
              ) {
                return bad('retained media chunk identity changed');
              }
              return { chunk: { ...chunk, fingerprint: nativeMark } };
            },
            limits,
            signal,
            owner,
          ) ?? null;
        }
        if (!result) return bad('missing retained media result');
        const confirmation = { ...identity, result };
        const { applied } = await pull('media-applied', confirmation, signal);
        if (canonicalJson(applied) !== canonicalJson(confirmation)) {
          bad('invalid retained media applied acknowledgement');
        }
      } catch (error) {
        signal?.throwIfAborted();
        failed(error);
      }
    }
  }
}
