import { act, renderHook, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

import { AccessRequest_Reason, OpenFileRefusal_Reason, type AccessRequest, type FileOutcome } from '../api/files';
import type { AccessView } from '../cache/follow';
import { useDocImages, type DocImages } from './docImages';

const content = new Uint8Array([0x89, 0x50]);
const image = (path: string): FileOutcome => ({ kind: 'image', path, mediaType: 'image/png', content });
const needsApproval = (path: string): FileOutcome => ({ kind: 'refused', reason: OpenFileRefusal_Reason.NEEDS_APPROVAL, message: '', path });
const request: AccessRequest = {
  id: 'a1',
  number: 1,
  path: '.private/chart.png',
  reason: AccessRequest_Reason.MATCHES_ASK,
  pattern: '.*',
  extension: '',
  approvalUrl: 'http://127.0.0.1:7331/access/a1',
  expiresAt: new Date(0),
};

// OpenFile answering each link with answers[link], or, for a file that asks unless noRequest, a new waiting
// request: a1, then a2, and so on.
function opener(answers: Record<string, FileOutcome>) {
  let requests = 0;
  return vi.fn((_from: string, link: string, noRequest?: boolean): Promise<FileOutcome> => {
    const a = answers[link];
    if (!a) return Promise.reject(new Error(`no ${link}`));
    if (a.kind === 'refused' && a.reason === OpenFileRefusal_Reason.NEEDS_APPROVAL && !noRequest) {
      const id = `a${++requests}`;
      return Promise.resolve({ kind: 'waiting', request: { ...request, id, approvalUrl: `http://127.0.0.1:7331/access/${id}` } });
    }
    return Promise.resolve(a);
  });
}

function hook(images: DocImages, srcs: string[]) {
  return renderHook(({ images, srcs }) => useDocImages(images, srcs), { initialProps: { images, srcs } });
}

it('asks for each image named by a path once, making no request, and none for a remote one', async () => {
  const open = opener({ 'diagram.png': image('docs/diagram.png'), '../.private/chart.png': needsApproval('.private/chart.png') });
  const srcs = ['diagram.png', '../.private/chart.png', 'https://example.com/a.png', 'javascript:alert(1)'];
  const { result, rerender } = hook({ from: 'docs/spec.md', open }, srcs);
  await waitFor(() => expect(result.current.images).toHaveLength(2));
  expect(result.current.images).toEqual([
    { src: 'diagram.png', state: 'drawn', type: 'image/png', content },
    { src: '../.private/chart.png', state: 'asks' },
  ]);
  rerender({ images: { from: 'docs/spec.md', open }, srcs: [...srcs, 'diagram.png'] });
  expect(open.mock.calls).toEqual([
    ['docs/spec.md', 'diagram.png', true],
    ['docs/spec.md', '../.private/chart.png', true],
  ]);
});

it('asks for an image that asks only once Show image is pressed, and draws it once approved', async () => {
  const open = opener({ 'chart.png': needsApproval('.private/chart.png') });
  const { result, rerender } = hook({ from: 'docs/spec.md', open }, ['chart.png']);
  await waitFor(() => expect(result.current.images).toEqual([{ src: 'chart.png', state: 'asks' }]));

  act(() => result.current.show('chart.png'));
  expect(result.current.images).toEqual([{ src: 'chart.png', state: 'asking' }]);
  await waitFor(() => expect(result.current.images).toEqual([{ src: 'chart.png', state: 'waiting', approvalUrl: request.approvalUrl }]));
  expect(open).toHaveBeenLastCalledWith('docs/spec.md', 'chart.png', false);
  // Pressed again meanwhile, it asks nothing more.
  act(() => result.current.show('chart.png'));
  expect(open).toHaveBeenCalledTimes(2);

  open.mockResolvedValueOnce(image('.private/chart.png'));
  const access: AccessView = { waiting: [], answered: { a1: 'approved' } };
  rerender({ images: { from: 'docs/spec.md', open, access }, srcs: ['chart.png'] });
  await waitFor(() => expect(result.current.images).toEqual([{ src: 'chart.png', state: 'drawn', type: 'image/png', content }]));
  expect(open).toHaveBeenLastCalledWith('docs/spec.md', 'chart.png', true);
  expect(open).toHaveBeenCalledTimes(3);
});

it('offers Show image again for a request that expired, shows the alt text for one denied, and says why a press asked nothing', async () => {
  const open = opener({ 'chart.png': needsApproval('.private/chart.png') });
  const { result, rerender } = hook({ from: 'docs/spec.md', open }, ['chart.png']);
  await waitFor(() => expect(result.current.images).toEqual([{ src: 'chart.png', state: 'asks' }]));
  act(() => result.current.show('chart.png'));
  await waitFor(() => expect(result.current.images[0].state).toBe('waiting'));

  rerender({ images: { from: 'docs/spec.md', open, access: { waiting: [], answered: { a1: 'expired' } } }, srcs: ['chart.png'] });
  expect(result.current.images).toEqual([{ src: 'chart.png', state: 'asks', note: 'Nobody answered in time.' }]);

  open.mockResolvedValueOnce({ kind: 'refused', reason: OpenFileRefusal_Reason.TOO_MANY_REQUESTS, message: '', path: '.private/chart.png' });
  act(() => result.current.show('chart.png'));
  await waitFor(() => expect(result.current.images[0]).toMatchObject({ state: 'asks', note: expect.stringMatching(/^Not asked: this browser already has 3 files waiting/) }));

  act(() => result.current.show('chart.png'));
  await waitFor(() => expect(result.current.images[0]).toMatchObject({ state: 'waiting', approvalUrl: 'http://127.0.0.1:7331/access/a2' }));
  rerender({ images: { from: 'docs/spec.md', open, access: { waiting: [], answered: { a1: 'expired', a2: 'denied' } } }, srcs: ['chart.png'] });
  expect(result.current.images).toEqual([{ src: 'chart.png', state: 'none' }]);
});

it('shows the alt text for a missing file, and asks again for one unanswered once OpenFile changes', async () => {
  const missing: FileOutcome = { kind: 'refused', reason: OpenFileRefusal_Reason.MISSING, message: '', path: 'docs/gone.png' };
  const open = opener({ 'gone.png': missing });
  open.mockRejectedValueOnce(new Error('offline'));
  const { result, rerender } = hook({ from: 'docs/spec.md', open }, ['gone.png']);
  await waitFor(() => expect(result.current.images).toEqual([{ src: 'gone.png', state: 'none' }]));
  expect(open).toHaveBeenCalledTimes(1);

  // vi.fn returns a mock it is given as it is, so each new OpenFile wraps it.
  const another = () => vi.fn((...args: Parameters<typeof open>) => open(...args));
  const reconnected = another();
  rerender({ images: { from: 'docs/spec.md', open: reconnected }, srcs: ['gone.png'] });
  await waitFor(() => expect(reconnected).toHaveBeenCalledTimes(1));
  rerender({ images: { from: 'docs/spec.md', open: another() }, srcs: ['gone.png'] });
  expect(open).toHaveBeenCalledTimes(2);
});

it('asks anew for the images of another doc, whose links are its own', async () => {
  const open = opener({ 'diagram.png': image('docs/diagram.png') });
  const { result, rerender } = hook({ from: 'docs/spec.md', open }, ['diagram.png']);
  await waitFor(() => expect(result.current.images).toHaveLength(1));
  rerender({ images: { from: 'notes/plan.md', open }, srcs: ['diagram.png'] });
  expect(result.current.images).toEqual([]);
  await waitFor(() => expect(result.current.images).toHaveLength(1));
  expect(open).toHaveBeenLastCalledWith('notes/plan.md', 'diagram.png', true);
});
