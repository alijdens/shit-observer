// How a browser describes itself to the owner, such as "Firefox on Linux", from its user agent.
export function deviceDescription(ua: string): string {
  const browser = /Edg\//.test(ua)
    ? 'Edge'
    : /(Firefox|FxiOS)\//.test(ua)
      ? 'Firefox'
      : /(Chrome|CriOS)\//.test(ua)
        ? 'Chrome'
        : /Safari\//.test(ua)
          ? 'Safari'
          : 'A browser';
  // Android's user agents also say Linux, and iPhones' Mac OS X, so those come first.
  const os = /Android/.test(ua)
    ? 'Android'
    : /iPhone/.test(ua)
      ? 'iPhone'
      : /iPad/.test(ua)
        ? 'iPad'
        : /Windows/.test(ua)
          ? 'Windows'
          : /CrOS/.test(ua)
            ? 'ChromeOS'
            : /Macintosh|Mac OS X/.test(ua)
              ? 'macOS'
              : /Linux/.test(ua)
                ? 'Linux'
                : 'an unknown system';
  return `${browser} on ${os}`;
}
