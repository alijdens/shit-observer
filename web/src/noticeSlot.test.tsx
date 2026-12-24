import { act, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { beforeAll, expect, it, vi } from 'vitest';

import { HeaderNotices, ReviewBar, Shell } from './AppHeader';
import { PROTOCOL_VERSION } from './channel/session';
import { Notice } from './Notice';

// The relay serves a newer line, so this shit needs updating; asked once for the whole file.
beforeAll(() => {
  vi.stubGlobal('fetch', async () => Response.json({ protocol_version: PROTOCOL_VERSION + 1 }));
  return () => vi.unstubAllGlobals();
});

async function page(review: boolean) {
  render(
    <MemoryRouter>
      <Shell update>
        {review && <ReviewBar />}
        <HeaderNotices>
          <Notice label="Later">Later</Notice>
        </HeaderNotices>
        <HeaderNotices urgent>
          <Notice label="Urgent" warning>
            Urgent
          </Notice>
        </HeaderNotices>
      </Shell>
    </MemoryRouter>,
  );
  await act(async () => {});
}

const names = (el: HTMLElement) => within(el).getAllByRole('status').map((s) => s.getAttribute('aria-label'));

it('puts a review’s notices under the bar’s line, the urgent ones first, then that this shit needs updating, then the others', async () => {
  await page(true);
  const header = screen.getByRole('banner');
  expect(names(header)).toEqual(['Urgent', 'shit needs updating', 'Later']);
  expect(header.querySelector('.app-header-bar')!.compareDocumentPosition(header.querySelector('.notice-slot')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(within(header).getByRole('status', { name: 'shit needs updating' })).toHaveTextContent('This shit needs updating.');
});

it('says this shit needs updating above the header on a page without the review bar', async () => {
  await page(false);
  const header = screen.getByRole('banner');
  expect(names(header)).toEqual(['Urgent', 'Later']);
  const older = document.querySelector('.older-line')!;
  expect(older.nextElementSibling).toBe(header);
  expect(older).toHaveTextContent('This shit needs updating: run shit update on the computer it runs on, or ask your agent to.');
});
