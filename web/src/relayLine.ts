/** The line of the latest app the server serves, from its /health; undefined when the request fails or the
 * answer has no line. The daemon's line is its app's. */
export async function relayLine(get: typeof fetch = fetch): Promise<number | undefined> {
  try {
    const res = await get('/health', { cache: 'no-store' });
    const { protocol_version: line } = (await res.json()) as { protocol_version?: unknown };
    return typeof line === 'number' && Number.isInteger(line) ? line : undefined;
  } catch {
    return undefined;
  }
}
