// Full-screen view of a concept map: opens with the whole map fitted to the
// screen; pinch, wheel or the buttons zoom, dragging moves it. Zooming changes
// the SVG's viewBox, so the text stays sharp at any size.
window.SC = window.SC || {};

SC.MapViewer = (() => {
  const $ = (id) => document.getElementById(id);
  const MAX_ZOOM = 12; // times the fitted size
  const TAP = 8; // px of movement that turns a tap into a drag

  let size = null; // the map's own size
  let view = null; // { k: screen px per map unit, x, y: map's top-left on screen }
  let onPick = null;
  const fingers = new Map();
  let tap = null; // { target, x, y } while the gesture may still be a tap

  const stage = () => $("map-full-stage");

  function fitScale() {
    const r = stage().getBoundingClientRect();
    return Math.min(r.width / size.width, r.height / size.height);
  }

  // Keeps the map inside the screen: centered when smaller, no gaps when larger.
  function draw() {
    const r = stage().getBoundingClientRect();
    if (!r.width || !r.height) return;
    const min = fitScale();
    view.k = Math.min(Math.max(view.k, min), min * MAX_ZOOM);
    const clamp = (v, room) => (room >= 0 ? room / 2 : Math.min(0, Math.max(room, v)));
    view.x = clamp(view.x, r.width - size.width * view.k);
    view.y = clamp(view.y, r.height - size.height * view.k);
    const { k, x, y } = view;
    stage().querySelector("svg").setAttribute("viewBox", `${-x / k} ${-y / k} ${r.width / k} ${r.height / k}`);
    $("btn-map-full-out").disabled = $("btn-map-full-fit").disabled = k <= min * 1.001;
    $("btn-map-full-in").disabled = k >= min * MAX_ZOOM * 0.999;
  }

  function fit() {
    view = { k: fitScale(), x: 0, y: 0 };
    draw();
  }

  // Zooms so that the map point now under (px, py) stays there.
  function zoom(factor, px, py) {
    const min = fitScale();
    const k = Math.min(Math.max(view.k * factor, min), min * MAX_ZOOM);
    view.x = px - ((px - view.x) * k) / view.k;
    view.y = py - ((py - view.y) * k) / view.k;
    view.k = k;
    draw();
  }

  function zoomCenter(factor) {
    const r = stage().getBoundingClientRect();
    zoom(factor, r.width / 2, r.height / 2);
  }

  // The middle of the fingers on the stage, and the distance between them.
  function grip() {
    const r = stage().getBoundingClientRect();
    const [a, b = a] = [...fingers.values()];
    return { x: (a.x + b.x) / 2 - r.left, y: (a.y + b.y) / 2 - r.top, spread: Math.hypot(a.x - b.x, a.y - b.y) };
  }

  function choose(target) {
    const g = target && target.closest("[data-concept]");
    if (!g) return false;
    $("map-full").close();
    onPick(g.dataset.concept);
    return true;
  }

  function open(map, { selected, pick }) {
    const { svg, width, height } = SC.ConceptMap.toSvg(map, { selected });
    size = { width, height };
    onPick = pick;
    fingers.clear();
    tap = null;
    stage().innerHTML = svg;
    $("map-full").showModal();
    fit();
  }

  function init() {
    const el = stage();
    $("btn-map-full-close").onclick = () => $("map-full").close();
    $("btn-map-full-in").onclick = () => zoomCenter(1.6);
    $("btn-map-full-out").onclick = () => zoomCenter(1 / 1.6);
    $("btn-map-full-fit").onclick = fit;
    $("map-full").addEventListener("close", () => (el.innerHTML = ""));

    el.addEventListener("pointerdown", (e) => {
      if (e.button) return;
      fingers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      tap = fingers.size === 1 ? { target: e.target, x: e.clientX, y: e.clientY } : null;
      el.setPointerCapture(e.pointerId);
    });
    el.addEventListener("pointermove", (e) => {
      if (!fingers.has(e.pointerId)) return;
      if (tap) {
        if (Math.hypot(e.clientX - tap.x, e.clientY - tap.y) < TAP) return;
        tap = null;
      }
      const before = grip();
      fingers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      const after = grip();
      view.x += after.x - before.x;
      view.y += after.y - before.y;
      zoom(before.spread && after.spread ? after.spread / before.spread : 1, after.x, after.y);
    });
    el.addEventListener("pointerup", (e) => fingers.delete(e.pointerId));
    el.addEventListener("pointercancel", (e) => {
      fingers.delete(e.pointerId);
      tap = null;
    });
    // Choosing waits for the click: closing on pointerup would let that click
    // land on the page underneath. The capture above hides its real target.
    el.addEventListener("click", () => {
      const tapped = tap;
      tap = null;
      if (tapped) choose(tapped.target);
    });
    // Without this Chrome starts a fling after a quick drag, and drops the next
    // tap (on the buttons too).
    el.addEventListener("touchmove", (e) => e.preventDefault(), { passive: false });
    el.addEventListener("wheel", (e) => {
      e.preventDefault();
      const r = el.getBoundingClientRect();
      zoom(Math.exp(-e.deltaY * 0.002), e.clientX - r.left, e.clientY - r.top);
    }, { passive: false });
    el.addEventListener("keydown", (e) => {
      if ((e.key === "Enter" || e.key === " ") && choose(e.target)) e.preventDefault();
    });
    window.addEventListener("resize", () => {
      if (!$("map-full").open) return;
      // Turning the phone: a fitted map is fitted again, a zoomed one stays put.
      if ($("btn-map-full-fit").disabled) fit();
      else draw();
    });
  }

  return { init, open };
})();
