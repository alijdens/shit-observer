import { test } from '@playwright/test';

import { before } from './release-version';

// The release of the shit under test, as 0.4.0, when the run drives an older one; unset
// when it drives the tree's.
const underTest = process.env.SHIT_E2E_RELEASE;

// Skips the calling test when the shit under test is a release before version, as 0.5.0: the release that brought
// what the test needs. Without it, the test fails on an older shit of the line, which is breaking.
// Call it first thing in the test.
export function needsRelease(version: string) {
  test.info().annotations.push({ type: NEEDS_RELEASE, description: version });
  test.skip(before(underTest, version), `needs shit ${version}`);
}

// Skips the calling test unless the shit under test is a release before version: a test that what version changed
// still holds the older way for an older shit, as a view the app keeps for it. Call it first thing in the test.
export function releasedBefore(version: string) {
  test.skip(!before(underTest, version), `tests a shit before ${version}`);
}

// The annotation needsRelease leaves on a test, which e2e/release-reporter.ts reads.
export const NEEDS_RELEASE = 'needs release';
