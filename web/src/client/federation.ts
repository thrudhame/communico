import type { PeerAddress, SavePeer } from '../protocol/types.ts';
import type { AdminApi } from './api.ts';

export function createFederationClient(api: AdminApi) {
  function blocks(signal?: AbortSignal) {
    return api.request('GET /federation/blocks', { signal });
  }

  function saveBlock(pattern: string, note?: string, signal?: AbortSignal) {
    return api.request('POST /federation/blocks', {
      body: { pattern, note },
      signal,
    });
  }

  function removeBlock(pattern: string, signal?: AbortSignal) {
    return api.request('DELETE /federation/blocks/:pattern', {
      params: { pattern },
      signal,
    });
  }

  function peers(signal?: AbortSignal) {
    return api.request('GET /federation/peers', { signal });
  }

  function savePeer(body: SavePeer, signal?: AbortSignal) {
    return api.request('POST /federation/peers', { body, signal });
  }

  function removePeer(name: string, signal?: AbortSignal) {
    return api.request('DELETE /federation/peers/:name', {
      params: { name },
      signal,
    });
  }

  function pending(signal?: AbortSignal) {
    return api.request('GET /federation/pending', { signal });
  }

  function approve(name: string, body?: PeerAddress, signal?: AbortSignal) {
    return api.request('POST /federation/pending/:name/approve', {
      params: { name },
      body,
      signal,
    });
  }

  function reject(name: string, block?: boolean, signal?: AbortSignal) {
    return api.request('POST /federation/pending/:name/reject', {
      params: { name },
      body: { block },
      signal,
    });
  }

  function keys(name?: string, signal?: AbortSignal) {
    return api.request('GET /federation/keys', { query: { name }, signal });
  }

  function forgetKeys(name: string, signal?: AbortSignal) {
    return api.request('POST /federation/keys/:name/forget', {
      params: { name },
      signal,
    });
  }

  function acceptKeys(name: string, signal?: AbortSignal) {
    return api.request('POST /federation/keys/:name/accept', {
      params: { name },
      signal,
    });
  }

  function outbox(destination?: string, signal?: AbortSignal) {
    return api.request('GET /federation/outbox', {
      query: { destination },
      signal,
    });
  }

  function retry(destination: string, signal?: AbortSignal) {
    return api.request('POST /federation/outbox/:destination/retry', {
      params: { destination },
      signal,
    });
  }

  function prune(destination: string, signal?: AbortSignal) {
    return api.request('POST /federation/outbox/:destination/prune', {
      params: { destination },
      signal,
    });
  }

  return {
    blocks,
    saveBlock,
    removeBlock,
    peers,
    savePeer,
    removePeer,
    pending,
    approve,
    reject,
    keys,
    forgetKeys,
    acceptKeys,
    outbox,
    retry,
    prune,
  };
}
