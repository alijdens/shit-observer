// The landing's demo camera: the demo page tells the landing page
// what to frame, in its own window's coordinates, and the landing page moves the demo's frame over its
// slot to frame it. The frame is moved from outside: a transform on anything inside the demo page would
// become the containing block of the app's fixed bars, sheets, toasts and tap marks. Play and its round's
// end go through the same channel.
import type { Rect } from '../frame/messages';

// The demo's window, which the landing page scales to the width of a slot wider than 600px.
export const DEMO_SIZE = { width: 1200, height: 760 };

// How long a move takes at the script's own pace.
export const MOVE_MS = 1000;

// Without a zoom, the camera zooms until the target fills this share of the slot's width or height.
const FILL = 2 / 3;
const MAX_ZOOM = 2.5;

// Demo page → landing page. zoom is a multiple of the fit-to-slot scale; without one, FILL decides.
export interface CameraMove {
  kind: 'camera';
  rect: Rect;
  zoom?: number;
  ms: number;
}

const MAX_COORD = 1_000_000;
const MAX_MS = 60_000;

function finite(v: unknown, min: number, max: number): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max;
}

// Every message the demo page posts to the landing page: a camera move, that it waits on its first frame
// to be told to play, or that a round ended on its last frame.
export type FromDemo = CameraMove | { kind: 'ready' } | { kind: 'ended' };

// Every message the landing page posts to the demo page: play a round from the first frame.
export type ToDemo = { kind: 'play' };

function fields(data: unknown): Record<string, unknown> | undefined {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return undefined;
  return data as Record<string, unknown>;
}

export function parseFromDemo(data: unknown): FromDemo | undefined {
  const f = fields(data);
  switch (f?.kind) {
    case 'camera':
      return cameraMove(f);
    case 'ready':
    case 'ended':
      return { kind: f.kind };
  }
  return undefined;
}

export function parseToDemo(data: unknown): ToDemo | undefined {
  return fields(data)?.kind === 'play' ? { kind: 'play' } : undefined;
}

function cameraMove({ rect, zoom, ms }: Record<string, unknown>): CameraMove | undefined {
  if (typeof rect !== 'object' || rect === null || !finite(ms, 0, MAX_MS)) return undefined;
  const { left, top, width, height } = rect as Record<string, unknown>;
  if (!finite(left, -MAX_COORD, MAX_COORD) || !finite(top, -MAX_COORD, MAX_COORD)) return undefined;
  if (!finite(width, 0, MAX_COORD) || !finite(height, 0, MAX_COORD)) return undefined;
  if (zoom !== undefined && !finite(zoom, 1, MAX_ZOOM)) return undefined;
  return { kind: 'camera', rect: { left, top, width, height }, ...(zoom !== undefined && { zoom }), ms };
}

// A message from the demo's frame, which is same origin with the landing page: anything posted by another
// window or origin, or that doesn't parse, is none.
export function fromDemo(e: MessageEvent, frame: HTMLIFrameElement): FromDemo | undefined {
  if (!frame.contentWindow || e.source !== frame.contentWindow || e.origin !== window.location.origin) return undefined;
  return parseFromDemo(e.data);
}

// A message from the page framing the demo, of the demo's origin; opened on its own, the demo is its own
// parent, which tests post to.
export function toDemo(e: MessageEvent): ToDemo | undefined {
  if (e.source !== window.parent || e.origin !== window.location.origin) return undefined;
  return parseToDemo(e.data);
}

// Tells the page framing the demo, or the demo itself when opened on its own.
export function tellLanding(m: FromDemo): void {
  window.parent.postMessage(m, window.location.origin);
}

// The frame's transform in its slot: translate(x, y) scale(scale), from its top left corner.
export interface FrameTransform {
  scale: number;
  x: number;
  y: number;
}

// Frames target, or the whole demo without one, in a slot showing the demo's width. The frame always
// covers the slot: the zoom stays at least 1 and the frame never pans past the demo's edges.
export function frameTransform(slot: { width: number; height: number }, target?: Pick<CameraMove, 'rect' | 'zoom'>): FrameTransform {
  const fit = slot.width / DEMO_SIZE.width;
  if (!target) return { scale: fit, x: 0, y: 0 };
  const { rect } = target;
  // The demo's width and height the slot shows at the fit-to-slot scale.
  const [w, h] = [DEMO_SIZE.width, slot.height / fit];
  const fits = Math.min(w / rect.width, h / rect.height);
  const zoom = Math.max(1, Math.min(target.zoom ?? Math.min(MAX_ZOOM, Math.max(1, FILL * fits)), fits));
  const scale = fit * zoom;
  // Whole pixels towards the top left corner, which keeps the frame over the slot: the whole page, which a
  // slot shows give or take a fraction of a pixel, isn't panned at all, so moving there from the fit glides
  // nowhere.
  const clamp = (v: number, min: number) => Math.ceil(Math.min(0, Math.max(min, v))) || 0;
  return {
    scale,
    x: clamp(slot.width / 2 - scale * (rect.left + rect.width / 2), slot.width - DEMO_SIZE.width * scale),
    y: clamp(slot.height / 2 - scale * (rect.top + rect.height / 2), slot.height - DEMO_SIZE.height * scale),
  };
}
