/** The instance the page's own origin says it is, from its /instance; undefined when the request fails or
 * the answer has no id. Only the daemon answers: a relay serves its 404 or the app's page there. */
export async function instanceHere(get: typeof fetch = fetch): Promise<string | undefined> {
  try {
    const res = await get('/instance', { cache: 'no-store' });
    if (!res.ok) return undefined;
    const { id } = (await res.json()) as { id?: unknown };
    return typeof id === 'string' && id !== '' ? id : undefined;
  } catch {
    return undefined;
  }
}
