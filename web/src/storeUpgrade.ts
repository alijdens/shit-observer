// A browser store's upgrade, one step per version: after it,
// every record is in the shape the app reads, converted or removed on purpose by a step.

// What one version changed, run in the upgrade's transaction on a database at the version before it.
// It leaves what its version didn't change as it was.
export type Step = (db: IDBDatabase, tx: IDBTransaction) => void;

// A database's steps, which are the one source of its latest version: the version can't be raised
// without adding a step.
export class Steps {
  // first is the version the first step brings the database to, the one it had at 1.0.0. That step also
  // brings an empty database, or one at an older, unreleased version, there.
  constructor(
    readonly first: number,
    private readonly steps: readonly Step[],
  ) {
    if (steps.length === 0) throw new Error('a database needs a step');
  }

  get latest(): number {
    return this.first + this.steps.length - 1;
  }

  // Runs, in order, the steps after the version from, up to the version to.
  run(db: IDBDatabase, tx: IDBTransaction, from: number, to: number = this.latest): void {
    for (let v = Math.max(from + 1, this.first); v <= to; v++) this.steps[v - this.first](db, tx);
  }
}
