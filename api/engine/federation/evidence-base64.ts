// Retained bodies use canonical padded standard base64 (not Matrix's unpadded
// key alphabet). Chunk before string conversion: transaction bodies can be MBs.
export function evidenceBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let at = 0; at < bytes.length; at += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  }
  return btoa(binary);
}

export function evidenceBytes(value: string): Uint8Array<ArrayBuffer> {
  const binary = atob(value);
  const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
  if (evidenceBase64(bytes) !== value) {
    throw new TypeError('invalid retained body base64');
  }
  return bytes;
}
