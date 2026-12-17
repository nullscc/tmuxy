/**
 * Fitting the pane grid to a window tmux sized for someone else.
 *
 * Under `@tmuxy-size smallest` (the default) every client asks for what its
 * pane container holds and tmuxy normally takes the smallest. A native
 * viewer or another size policy can give the window a larger grid. Each
 * client fits its cells to the space available. The chrome and the sidebar
 * columns keep the measured cell; only the grid is scaled.
 */

import type { SizePolicy } from './wire';

export interface GridCell {
  charWidth: number;
  charHeight: number;
  /** letter-spacing that brings the font's advance up to `charWidth`. */
  cellGap: number;
  /** The grid's own font size in px when it is not the chrome's; null otherwise. */
  gridFontSize: number | null;
}

export const DEFAULT_SIZE_POLICY: SizePolicy = { mode: 'smallest' };

export function sameSizePolicy(a: SizePolicy, b: SizePolicy): boolean {
  const fa = fixedGridSize(a);
  const fb = fixedGridSize(b);
  return a.mode === b.mode && fa?.cols === fb?.cols && fa?.rows === fb?.rows;
}

export function fixedGridSize(policy: SizePolicy): { cols: number; rows: number } | null {
  return policy.mode === 'fixed' ? { cols: policy.cols, rows: policy.rows } : null;
}

/** Scales this close to 1 draw at the measured cell: a fraction of a pixel is not worth a new font. */
const SCALE_EPSILON = 0.005;

/**
 * The cell that draws `grid` inside `container`. `measured` is the cell the
 * font measures at `fontPx` (the chrome's terminal size).
 *
 * A grid too big for the container shrinks; a fixed one also grows to fill a
 * bigger container (the app "stretches"). Other policies keep the measured
 * cell when the grid already fits.
 */
export function fitGridCell(input: {
  measured: GridCell;
  policy: SizePolicy;
  grid: { cols: number; rows: number };
  container: { width: number; height: number };
  fontPx: number;
}): GridCell {
  const { measured, policy, grid, container, fontPx } = input;
  if (grid.cols <= 0 || grid.rows <= 0 || container.width <= 0 || container.height <= 0) {
    return measured;
  }
  const scale = Math.min(
    container.width / (grid.cols * measured.charWidth),
    container.height / (grid.rows * measured.charHeight),
  );
  if (scale >= 1 && (policy.mode !== 'fixed' || scale - 1 < SCALE_EPSILON)) return measured;

  const advancePerPx = (measured.charWidth - measured.cellGap) / fontPx;
  const fontSize = Math.floor(fontPx * scale * 10) / 10;
  const charWidth = measured.charWidth * scale;
  return {
    charWidth,
    charHeight: Math.max(1, Math.floor(measured.charHeight * scale)),
    cellGap: charWidth - fontSize * advancePerPx,
    gridFontSize: fontSize,
  };
}
