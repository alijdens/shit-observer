import { expect, it } from 'vitest';

import { PROTOCOL_VERSION } from './channel/session';
import { APP_BASE, APP_PAGES, appPath } from './appPages';

const isAppPage = (pathAndQuery: string) => APP_PAGES.some((page) => page.test(pathAndQuery));
const line = `/v/${PROTOCOL_VERSION}`;

it('is under the path of the line it speaks', () => {
  expect(APP_BASE).toBe(`${line}/`);
  expect(appPath('/pair')).toBe(`${line}/pair`);
  expect(appPath('/')).toBe(`${line}/`);
});

it.each(['/', '/?from=icon', '/pair', '/pair/', '/join', '/join/', '/i/q3JxV0d8pR2kM4tY7wNc9A/r/PUBQAFNG', '/i/q3JxV0d8pR2kM4tY7wNc9A/r/PUBQAFNG?x=1'])(
  '%s under the line is a page of the app',
  (path) => expect(isAppPage(line + path)).toBe(true),
);

it.each([
  '/i/q3JxV0d8pR2kM4tY7wNc9A/channel',
  '/i/q3JxV0d8pR2kM4tY7wNc9A/pair/channel',
  '/i/q3JxV0d8pR2kM4tY7wNc9A/join/channel',
  '/relay/register',
  '/health',
  '/push/key',
  '/',
  '/pair',
  '/i/q3JxV0d8pR2kM4tY7wNc9A/r/PUBQAFNG',
  `/v/${PROTOCOL_VERSION + 1}/pair`,
  `${line}//`,
  `${line}/i/q3JxV0d8pR2kM4tY7wNc9A/r/PUBQAFNG/more`,
  `${line}/frame.html`,
  `${line}/assets/main-1.js`,
  `${line}/pairing`,
  `${line}/joining`,
  `${line}/nope`,
])('%s is not a page of the app', (path) => expect(isAppPage(path)).toBe(false));
