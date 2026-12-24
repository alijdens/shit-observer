// The settings of the frame's diagram and table controls, in one place.

// How tall a table is shown, in CSS pixels, until "Show all rows".
export const TABLE_MAX_HEIGHT = 320;

// A diagram's zoom range, as a factor of its drawn size, and what a zoom button multiplies it by.
export const ZOOM_MIN = 0.1;
export const ZOOM_MAX = 8;
export const ZOOM_STEP = 1.25;

// Full screen opens a diagram filling the screen, and at least this many times as large as in the doc.
export const FULLSCREEN_ZOOM_IN = 1.5;

// Ctrl + wheel zooms by this factor's power of the wheel's delta in pixels.
export const WHEEL_ZOOM_BASE = 0.998;
