// @vitest-environment node
import { describe, expect, it } from 'vitest';

import { copyrightComments, inlinedIn, packageOf, pathComments } from './shippedPackages';

describe('packageOf', () => {
  const of = (id: string) => packageOf(id, '/src/shit/web/');

  it('names the directory of the package a module is in, the innermost', () => {
    expect(of('/src/shit/web/node_modules/react/index.js')).toBe('node_modules/react');
    expect(of('/src/shit/web/node_modules/@scope/x/a/b.css?inline')).toBe('node_modules/@scope/x');
    expect(of('\0/src/shit/web/node_modules/a/node_modules/b/i.js?commonjs-module')).toBe('node_modules/a/node_modules/b');
  });

  it("knows the bundler's own code and the app's", () => {
    expect(of('\0vite/preload-helper.js')).toBe('node_modules/vite');
    expect(of('/src/shit/web/src/main.tsx')).toBeUndefined();
    expect(of('/src/shit/site/main.ts')).toBeUndefined();
  });

  it('fails on a module of nothing it knows', () => {
    expect(() => of('\0helper')).toThrow('of no package known');
  });
});

it('finds the packages inside a bundled file by its source map', () => {
  expect(
    inlinedIn([
      '../src/own.ts',
      '../../node_modules/.pnpm/js-yaml@4.3.2/node_modules/js-yaml/index.js',
      '../../node_modules/.pnpm/@s+x@1.0.0-rc.1_y@2.0.0/node_modules/@s/x/a.js',
      '../../node_modules/.pnpm/fastdom@1.0.12_patch_hash=10bad/node_modules/fastdom/fastdom.js',
      '../../node_modules/plain/a.js',
      '../../node_modules/plain/b.js',
    ]),
  ).toEqual(['js-yaml@4.3.2', '@s/x@1.0.0-rc.1', 'fastdom@1.0.12', 'plain']);
});

it('finds the packages inside a bundled file by the comments of its bundler', () => {
  const code = `// ../../node_modules/.pnpm/uri@3.1.0/node_modules/uri/lib/index.mjs
var a = 1;
  // node_modules/plain/a.js
// See node_modules/other/a.js
// node_modules/other/a.js has more.
// src/own.ts
`;
  expect(inlinedIn(pathComments(code))).toEqual(['uri@3.1.0', 'plain']);
});

it('finds the comments with a copyright notice', () => {
  const code = `/*! Adapted from X, copyright Ann Author. */
const a = 1; /* the copyright sign: Copyright (C) and registered (R) */
/**
 * Does it.
 *
 * Copyright (c) 2008 Someone
 */
  // Copyright 2010 Other
  // All rights reserved.
const b = 2; // nothing
`;
  expect(copyrightComments(code)).toEqual([
    'Adapted from X, copyright Ann Author.',
    'Does it.\n\nCopyright (c) 2008 Someone',
    'Copyright 2010 Other\nAll rights reserved.',
  ]);
});
