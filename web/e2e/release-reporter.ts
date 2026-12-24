import type { FullResult, Reporter, TestCase, TestError } from '@playwright/test/reporter';

import { NEEDS_RELEASE } from './release';

// Reports a run with an older shit: each test that failed, as breaking against the
// release, and each skipped for needing a later one. A run that failed outside its tests, as a daemon of that shit
// not starting in the global setup, is breaking too.
export default class ReleaseReporter implements Reporter {
  private readonly tests: TestCase[] = [];
  private readonly release = `v${process.env.SHIT_E2E_RELEASE}`;
  private erred = false;

  onTestEnd(test: TestCase) {
    this.tests.push(test);
  }

  onError(_: TestError) {
    this.erred = true;
  }

  onEnd(result: FullResult) {
    const name = (t: TestCase) => t.titlePath().filter(Boolean).join(' › ');
    const failed = this.tests.filter((t) => t.outcome() === 'unexpected');
    const skipped = this.tests.filter((t) => t.outcome() === 'skipped' && t.annotations.some((a) => a.type === NEEDS_RELEASE));
    for (const t of skipped) {
      const needs = t.annotations.find((a) => a.type === NEEDS_RELEASE)!.description;
      console.error(`skipped with the shit of ${this.release}, for needing ${needs}: ${name(t)}`);
    }
    if (result.status === 'passed' && !this.erred && failed.length === 0) {
      console.error(`the relay's browser tests pass with the shit of ${this.release}`);
      return;
    }
    console.error(`breaking against ${this.release}:`);
    for (const t of failed) console.error(`  ${name(t)}`);
    if (failed.length === 0) {
      console.error(`  the run failed outside its tests (${result.status}): see the error above`);
    }
    console.error(
      `With the shit of ${this.release}, the run fails as above. If what fails came after that release, mark its test ` +
        `with needsRelease (web/e2e/release.ts), and have the app hide the feature or say it needs a newer shit. ` +
        `Otherwise undo the change, or raise PROTOCOL_VERSION_CURRENT: the release then ships as a new line.`,
    );
  }
}
