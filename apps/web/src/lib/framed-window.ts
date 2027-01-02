/** True when this document is embedded, including a cross-origin parent. */
export function isFramedWindow(win: Window = window): boolean {
  try {
    return win.top !== win.self;
  } catch {
    return true;
  }
}
