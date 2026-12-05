// Keyboard, mouse, touch, and the short on-screen label. Director mode and ?hud=0 show nothing at all.
const HINT = 'C driver\'s cab · D director · 1–5 cameras · drag to look · W / S speed · T station stops · Q low quality · H photo mode · M sound · ? shows this again';
const SHOT_KEYS = { Digit1: 'drone', Digit2: 'trackside', Digit3: 'bridge', Digit4: 'interior', Digit5: 'tunnel' };
const SHOT_NAMES = { drone: '1  Drone', trackside: '2  Trackside', bridge: '3  Viaduct', interior: '4  Window seat', tunnel: '5  Tunnel exit' };
const CLICK_SLOP = 6;   // pixels a press may wander and still count as a click or a tap

export function createControls({ element, hud, onGesture, onSelect, onCab, onDirector, onMute, onStops, onQuality, onLook, isDirector, isPhoto, onPhoto, onLeavePhoto }) {
  const held = new Set();
  let dragging = false;
  let dragged = 0;
  let pressedAt = null;
  let hintTimer = 0;

  const root = document.createElement('div');
  root.id = 'hud';
  root.innerHTML = '<div class="label"></div><div class="hint"></div>';
  if (hud) document.body.appendChild(root);
  const label = root.querySelector('.label');
  const hint = root.querySelector('.hint');
  hint.textContent = HINT;

  /** A camera's name for a moment; the list of keys only when asked for (and once when the ride starts). */
  function reveal(text, seconds = 3, keys = false) {
    if (!hud || isDirector() || isPhoto?.()) return;
    label.textContent = text;
    root.classList.toggle('keys', keys);
    root.classList.add('show');
    clearTimeout(hintTimer);
    hintTimer = setTimeout(() => root.classList.remove('show'), seconds * 1000);
  }

  function syncDirector() {
    const on = isDirector();
    document.body.classList.toggle('director', on);
    if (on) {
      root.classList.remove('show');
      if (document.pointerLockElement) document.exitPointerLock();
    }
  }

  addEventListener('keydown', (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    onGesture();
    if (e.code === 'KeyW' || e.code === 'KeyS') { held.add(e.code); return; }
    if (e.repeat) return;
    // C goes into the driver's cab, and from the cab back out to the drone. `onCab` says where it is headed.
    if (e.code === 'KeyC') { onLeavePhoto?.(); const into = onCab(); syncDirector(); reveal(into ? 'Driver\'s cab' : SHOT_NAMES.drone); }
    else if (e.code === 'KeyD') { onLeavePhoto?.(); onDirector(); syncDirector(); if (!isDirector()) reveal('Manual'); }
    else if (e.code === 'KeyH') { if (!isDirector()) { root.classList.remove('show'); onPhoto?.(); } }
    else if (e.code === 'Escape') onLeavePhoto?.();
    else if (e.key === '?') reveal('Controls', 6, true);
    else if (e.code === 'KeyM') { const muted = onMute(); reveal(muted ? 'Sound off' : 'Sound on', 2); }
    else if (e.code === 'KeyT') { const on = onStops(); reveal(on ? 'Station stops on' : 'Station stops off', 2.5); }
    else if (e.code === 'KeyQ') { const on = onQuality?.(); reveal(on ? 'Low quality on' : 'Low quality off', 2.5); }
    // A view of a place that had to wait for the departure says so instead of its name.
    else if (SHOT_KEYS[e.code]) { const id = SHOT_KEYS[e.code]; const note = onSelect(id); syncDirector(); reveal(note ?? SHOT_NAMES[id]); }
  });
  addEventListener('keyup', (e) => held.delete(e.code));
  addEventListener('blur', () => { held.clear(); dragging = false; });

  element.addEventListener('pointerdown', (e) => {
    onGesture();
    if (e.button !== 0) return;
    dragging = true; dragged = 0;
    pressedAt = { x: e.clientX, y: e.clientY };
  });
  addEventListener('pointerup', (e) => {
    if (dragging && dragged < CLICK_SLOP && !isDirector()) {
      // In photo mode a click or a tap is the way back. Otherwise it captures the mouse for free look.
      if (isPhoto?.()) onLeavePhoto?.();
      else if (e.pointerType !== 'touch' && !document.pointerLockElement) element.requestPointerLock?.();
    }
    dragging = false;
  });
  addEventListener('pointercancel', () => { dragging = false; });
  addEventListener('pointermove', (e) => {
    const locked = document.pointerLockElement === element;
    if (!dragging && !locked) return;
    if (dragging && pressedAt) dragged = Math.max(dragged, Math.hypot(e.clientX - pressedAt.x, e.clientY - pressedAt.y));
    if (locked) dragged += Math.abs(e.movementX) + Math.abs(e.movementY);
    onLook(e.movementX * 0.0023, e.movementY * 0.0021);
  });
  // The browser keeps the first Esc of a captured mouse to itself, so letting go must also leave photo mode.
  document.addEventListener('pointerlockchange', () => { if (!document.pointerLockElement && isPhoto?.()) onLeavePhoto?.(); });

  if (hud) setTimeout(() => reveal('Manual', 7, true), 1400);

  return {
    /** -1..1 throttle from W/S. */
    get throttle() { return (held.has('KeyW') ? 1 : 0) - (held.has('KeyS') ? 1 : 0); },
    reveal,
    syncDirector,
  };
}
