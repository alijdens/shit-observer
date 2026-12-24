// Raises database to version, as a newer app's upgrade would, without changing its stores.
export function raiseVersion(database: string, version: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(database, version);
    req.onsuccess = () => {
      req.result.close();
      resolve();
    };
    req.onerror = () => reject(req.error);
  });
}
