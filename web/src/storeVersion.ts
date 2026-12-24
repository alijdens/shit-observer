// A browser store that a newer app raised past the version this app opens, which IndexedDB refuses to
// open lower. The app says so rather than wiping it: the keys and the
// outbox can't be rebuilt.
export class NewerStoreError extends Error {
  constructor(readonly database: string) {
    super(`this browser has ${database} from a newer app`);
    this.name = 'NewerStoreError';
  }
}

// What opening database failed with: a NewerStoreError when the browser holds a newer version of it.
export function openError(database: string, err: DOMException | null): Error {
  if (err?.name === 'VersionError') return new NewerStoreError(database);
  return err ?? new Error(`opening ${database} failed`);
}
