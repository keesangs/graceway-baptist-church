/**
 * Christmas Trim — warm gold string lights along the upper edge of a hero.
 * Self-contained, dependency-free. Hard cutoff: end of Jan 4, 2027 (Pacific) = 2027-01-05T08:00:00.000Z (1799136000000).
 * Enforced on mount, on a timer, when the tab becomes visible, and on page restore.
 */
const TRIM_SRC =
  "data:image/svg+xml,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20width%3D%22600%22%20height%3D%2260%22%20viewBox%3D%220%200%20600%2060%22%20preserveAspectRatio%3D%22none%22%3E%3Cdefs%3E%3CradialGradient%20id%3D%22glow%22%3E%3Cstop%20stop-color%3D%22%23fff6c6%22%2F%3E%3Cstop%20offset%3D%22.38%22%20stop-color%3D%22%23ffd474%22%20stop-opacity%3D%22.85%22%2F%3E%3Cstop%20offset%3D%221%22%20stop-color%3D%22%23ffd474%22%20stop-opacity%3D%220%22%2F%3E%3C%2FradialGradient%3E%3Cg%20id%3D%22bulb%22%3E%3Ccircle%20cy%3D%229%22%20r%3D%2214%22%20fill%3D%22url(%23glow)%22%2F%3E%3Cpath%20d%3D%22M0%200v6%22%20stroke%3D%22%23635337%22%20stroke-width%3D%222%22%2F%3E%3Cellipse%20cy%3D%229%22%20rx%3D%222.5%22%20ry%3D%224.5%22%20fill%3D%22%23ffebac%22%20stroke%3D%22%23d79836%22%20stroke-width%3D%22.7%22%2F%3E%3C%2Fg%3E%3C%2Fdefs%3E%3Cpath%20d%3D%22M-2%206%20Q75%2066%20150%206%20Q225%2066%20300%206%20Q375%2066%20450%206%20Q525%2066%20602%206%22%20fill%3D%22none%22%20stroke%3D%22%2347503d%22%20stroke-width%3D%222.3%22%2F%3E%3Cuse%20href%3D%22%23bulb%22%20x%3D%2212.5%22%20y%3D%2215.2%22%2F%3E%3Cuse%20href%3D%22%23bulb%22%20x%3D%2237.5%22%20y%3D%2228.5%22%2F%3E%3Cuse%20href%3D%22%23bulb%22%20x%3D%2262.5%22%20y%3D%2235.2%22%2F%3E%3Cuse%20href%3D%22%23bulb%22%20x%3D%2287.5%22%20y%3D%2235.2%22%2F%3E%3Cuse%20href%3D%22%23bulb%22%20x%3D%22112.5%22%20y%3D%2228.5%22%2F%3E%3Cuse%20href%3D%22%23bulb%22%20x%3D%22137.5%22%20y%3D%2215.2%22%2F%3E%3Cuse%20href%3D%22%23bulb%22%20x%3D%22162.5%22%20y%3D%2215.2%22%2F%3E%3Cuse%20href%3D%22%23bulb%22%20x%3D%22187.5%22%20y%3D%2228.5%22%2F%3E%3Cuse%20href%3D%22%23bulb%22%20x%3D%22212.5%22%20y%3D%2235.2%22%2F%3E%3Cuse%20href%3D%22%23bulb%22%20x%3D%22237.5%22%20y%3D%2235.2%22%2F%3E%3Cuse%20href%3D%22%23bulb%22%20x%3D%22262.5%22%20y%3D%2228.5%22%2F%3E%3Cuse%20href%3D%22%23bulb%22%20x%3D%22287.5%22%20y%3D%2215.2%22%2F%3E%3Cuse%20href%3D%22%23bulb%22%20x%3D%22312.5%22%20y%3D%2215.2%22%2F%3E%3Cuse%20href%3D%22%23bulb%22%20x%3D%22337.5%22%20y%3D%2228.5%22%2F%3E%3Cuse%20href%3D%22%23bulb%22%20x%3D%22362.5%22%20y%3D%2235.2%22%2F%3E%3Cuse%20href%3D%22%23bulb%22%20x%3D%22387.5%22%20y%3D%2235.2%22%2F%3E%3Cuse%20href%3D%22%23bulb%22%20x%3D%22412.5%22%20y%3D%2228.5%22%2F%3E%3Cuse%20href%3D%22%23bulb%22%20x%3D%22437.5%22%20y%3D%2215.2%22%2F%3E%3Cuse%20href%3D%22%23bulb%22%20x%3D%22462.5%22%20y%3D%2215.2%22%2F%3E%3Cuse%20href%3D%22%23bulb%22%20x%3D%22487.5%22%20y%3D%2228.5%22%2F%3E%3Cuse%20href%3D%22%23bulb%22%20x%3D%22512.5%22%20y%3D%2235.2%22%2F%3E%3Cuse%20href%3D%22%23bulb%22%20x%3D%22537.5%22%20y%3D%2235.2%22%2F%3E%3Cuse%20href%3D%22%23bulb%22%20x%3D%22562.5%22%20y%3D%2228.5%22%2F%3E%3Cuse%20href%3D%22%23bulb%22%20x%3D%22587.5%22%20y%3D%2215.2%22%2F%3E%3C%2Fsvg%3E";

export function mountChristmasTrim(hero: HTMLElement | null | undefined): () => void {
  const expires = 1799136000000; // 2027-01-05T08:00:00.000Z = last minute of Jan 4, 2027 Pacific
  if (!hero || Date.now() >= expires) return () => {};

  const trim = document.createElement("img");
  trim.src = TRIM_SRC;
  trim.alt = "";
  trim.setAttribute("aria-hidden", "true");
  trim.draggable = false;
  trim.style.cssText =
    "position:absolute;top:0;left:0;width:100%;height:clamp(28px,6vw,72px);object-fit:fill;pointer-events:none;user-select:none;z-index:1";
  hero.appendChild(trim);

  let timer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;

  function cleanup() {
    if (disposed) return;
    disposed = true;
    clearTimeout(timer);
    trim.remove();
    document.removeEventListener("visibilitychange", check);
    window.removeEventListener("pageshow", check);
  }

  function check() {
    clearTimeout(timer);
    const left = expires - Date.now();
    if (left <= 0) {
      cleanup();
      return;
    }
    timer = setTimeout(check, Math.min(left, 2147483647));
  }

  document.addEventListener("visibilitychange", check);
  window.addEventListener("pageshow", check);
  check();

  return cleanup;
}
