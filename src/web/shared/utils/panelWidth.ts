export const PANEL_MIN = 340;
const PANEL_MIN_NARROW = 300;
export const PANEL_MAX = 900;
export const PANEL_DEFAULT = 420;
const PANEL_WIDE = 760;

/** The map keeps most of a half-width window; on wide screens the panel may take up to 70%. */
export function widestPanel(windowWidth: number): number {
  const share = windowWidth < 1024 ? 0.42 : 0.7;
  return Math.max(PANEL_MIN_NARROW, Math.min(PANEL_MAX, Math.floor(windowWidth * share)));
}

/** Target width when widening for reading, capped to what the current window allows. */
export function widePanelTarget(windowWidth: number): number {
  return Math.min(PANEL_WIDE, widestPanel(windowWidth));
}

export function isPanelWide(storedWidth: number, windowWidth: number): boolean {
  const max = widestPanel(windowWidth);
  const effective = Math.min(storedWidth, max);
  return effective >= Math.min(PANEL_WIDE, max) - 4;
}

/** True only when the window is wide enough that toggling wide reading mode changes the width. */
export function canWidenPanel(windowWidth: number): boolean {
  return widestPanel(windowWidth) > PANEL_DEFAULT + 40;
}
