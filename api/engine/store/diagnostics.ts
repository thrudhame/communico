/** A diagnostic sink (including stderr) can fail independently of Store I/O. */
export function reportStoreFailure(
  message: string,
  path: string,
  error: unknown,
): void {
  try {
    console.error(message, path, error);
  } catch {
    // Do not turn a diagnostic failure into a storage result.
  }
}
