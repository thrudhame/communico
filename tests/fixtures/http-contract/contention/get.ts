import { StoreConflictError } from '#engine/store/db.ts';
import { StoreError } from '#engine/store/ffi.ts';

export default function () {
  throw new StoreConflictError(
    'private-store-path',
    20,
    new StoreError(5, 'busy', 'busy'),
  );
}
