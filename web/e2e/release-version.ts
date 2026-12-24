// Whether the shit under test, the release it is as 0.4.0 or undefined for the tree's, comes before version, as 0.5.0.
// A version that isn't a release's throws even with the tree's shit, so a typo fails a run on the tree too.
export function before(underTest: string | undefined, version: string): boolean {
  const needed = parse(version);
  return underTest !== undefined && compare(parse(underTest), needed) < 0;
}

function compare(x: number[], y: number[]): number {
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
}

function parse(version: string): number[] {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`${version} isn't a release version, as 0.4.0`);
  return version.split('.').map(Number);
}
