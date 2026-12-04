// The manual-mode HUD: the hour and the weather, the next station, the speed, photo mode and sound.
// It only reads the ride (through `read`) and sends intents back; it owns no game state of its own.
// Director mode hides it through body.director, and ?hud=0 never builds it, so recordings stay clean.

/** Clock time in minutes against time of day, following the sun: 11° at 18:23 down to -7.5° at 20:26. */
const CLOCK = [[0, 1103], [0.46, 1164], [0.6, 1184], [0.78, 1204], [1, 1226]];
const NIGHT_PACE = 0.26;   // clock minutes per second once the sky has settled into night, the pace of golden hour
const PLATFORM_HALF = 46;  // metres from a station's middle to either end of its platform
const SHORTEST_LEG = 1000; // the approach line never starts more than part full, even after a jump close to a station

/** `night` is the number of seconds the sky has been holding at its darkest; the clock carries on through them. */
export function clockAt(t, night = 0) {
  let i = 0;
  while (i < CLOCK.length - 2 && t > CLOCK[i + 1][0]) i++;
  const [t0, m0] = CLOCK[i], [t1, m1] = CLOCK[i + 1];
  const minutes = Math.floor(m0 + (m1 - m0) * Math.min(1, Math.max(0, (t - t0) / (t1 - t0))) + night * NIGHT_PACE) % 1440;
  return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
}

export function phaseAt(t, night = 0) {
  if (night > 90) return 'Night';
  return t < 0.36 ? 'Golden hour' : t < 0.56 ? 'Sunset' : t < 0.86 ? 'Dusk' : 'Blue hour';
}

/**
 * Describes only what the sky and the haze are really showing; there is no weather simulation behind it.
 * The high cloud stays up all evening, and stars are only named once the sun is down and they can be seen.
 */
export function weatherAt(stars, valley) {
  if (stars >= 0.45) return 'High thin cloud, stars out';
  if (stars >= 0.12) return 'High thin cloud, first stars';
  return valley > 0.35 ? 'Clear, haze in the valley' : 'Clear, high thin cloud';
}

export function distanceText(metres) {
  if (metres <= PLATFORM_HALF + 4) return 'Passing now';   // from the engine reaching the platform until the board moves on
  if (metres < 995) return `${Math.round(metres / 10) * 10} m`;
  return `${(metres / 1000).toFixed(1)} km`;
}

/**
 * The first station the train has not yet left: it stays on the board until the last coach has cleared the
 * platform. `trainLength` is in metres; distances are measured from the front of the engine.
 */
export function createStationFinder({ layout, terrain, track }, trainLength = 124) {
  const leftBehind = trainLength + PLATFORM_HALF;
  let current = null;
  let before = NaN;
  return function nextStation(sFront) {
    // Look again once the station is behind us, and whenever a camera move has carried the train somewhere else.
    if (!current || current.s - sFront < -leftBehind || !(Math.abs(sFront - before) < 150)) {
      // The search starts behind the engine, so a station stays on the board while the train runs through it.
      let seg = layout.nextOfType('town', track.zOfS(sFront) - leftBehind - 700);
      for (;;) {
        const plan = terrain.features(seg).plan;
        const s = track.sOfZ(plan.station.zc);
        if (s - sFront >= -leftBehind) {
          current = { name: plan.name, s, leg: Math.max(SHORTEST_LEG, s - sFront) };
          break;
        }
        seg = layout.nextOfType('town', seg.zc + 1);
      }
    }
    before = sFront;
    const distance = current.s - sFront;
    return { name: current.name, distance, progress: Math.min(1, Math.max(0, 1 - distance / current.leg)) };
  };
}

const ICONS = {
  photo: '<path d="M3.5 8.5h3.2l1.6-2.4h7.4l1.6 2.4h3.2v10h-17z"/><circle cx="12" cy="13.2" r="3.4"/>',
  stops: '<circle cx="12" cy="12" r="8.2"/><path d="M12 7.2V12l3.3 2"/>',
  on: '<path d="M4 9.5h3.2L12 5.6v12.8l-4.8-3.9H4z"/><path d="M15.2 9.2a4 4 0 0 1 0 5.6"/><path d="M17.6 6.8a7.4 7.4 0 0 1 0 10.4"/>',
  off: '<path d="M4 9.5h3.2L12 5.6v12.8l-4.8-3.9H4z"/><path d="M15.4 9.6l4.8 4.8"/><path d="M20.2 9.6l-4.8 4.8"/>',
};
const icon = (name) => `<svg viewBox="0 0 24 24" aria-hidden="true">${ICONS[name]}</svg>`;

const MARKUP = `
  <section class="gl-sky" aria-label="Time and weather">
    <div class="gl-time"></div>
    <div class="gl-rule-v"></div>
    <div><div class="gl-caps gl-phase"></div><div class="gl-weather"></div></div>
  </section>
  <section class="gl-station" aria-label="Next station">
    <div class="gl-caps">Next station</div>
    <div class="gl-name"></div>
    <div class="gl-approach"><i></i><b></b></div>
    <div class="gl-distance"></div>
  </section>
  <section class="gl-speed" aria-label="Train speed">
    <div class="gl-reading"><span class="gl-kmh"></span><span class="gl-caps">km/h</span></div>
    <div class="gl-gauge"><i></i></div>
  </section>
  <nav class="gl-buttons">
    <button type="button" class="gl-stops"></button>
    <button type="button" class="gl-photo" aria-label="Photo mode" data-tip="Photo mode · H">${icon('photo')}</button>
    <button type="button" class="gl-sound"></button>
  </nav>`;

export function createHud({ enabled, world, read, inCab, topSpeed, trainLength, sound, stops, onGesture }) {
  if (!enabled) return { update() {}, show() {}, setPhoto() {}, togglePhoto() {}, get photo() { return false; } };

  // The way into the cab and out again. It stands apart from the rest of the HUD, which waits a moment
  // before it fades in: this one is there from the first frame.
  const cabKey = document.createElement('div');
  cabKey.id = 'gl-cabkey';
  cabKey.innerHTML = '<kbd>C</kbd><span></span>';
  document.body.appendChild(cabKey);
  const cabWords = cabKey.querySelector('span');
  let cabShown = null;
  function syncCabKey() {
    const inside = inCab();
    if (inside === cabShown) return;
    cabShown = inside;
    cabWords.textContent = inside ? 'back outside' : 'driver\'s cab';
  }
  syncCabKey();

  const root = document.createElement('div');
  root.id = 'gl-hud';
  root.innerHTML = MARKUP;
  document.body.appendChild(root);
  const toast = document.createElement('div');
  toast.id = 'gl-toast';
  toast.textContent = matchMedia('(pointer: coarse)').matches
    ? 'Photo mode  ·  tap to bring the controls back' : 'Photo mode  ·  click, H or Esc brings the controls back';
  document.body.appendChild(toast);

  const $ = (selector) => root.querySelector(selector);
  const el = {
    time: $('.gl-time'), phase: $('.gl-phase'), weather: $('.gl-weather'), name: $('.gl-name'), distance: $('.gl-distance'),
    approach: $('.gl-approach'), kmh: $('.gl-kmh'), gauge: $('.gl-gauge'), stops: $('.gl-stops'), photo: $('.gl-photo'), sound: $('.gl-sound'), sky: $('.gl-sky'),
  };
  const nextStation = createStationFinder(world, trainLength);
  const shown = new Map();
  /** Touch the page only when a value really changes. */
  const put = (key, value, apply) => {
    if (shown.get(key) === value) return;
    shown.set(key, value);
    apply(value);
  };
  const text = (key, value) => put(key, value, (v) => { el[key].textContent = v; });

  let last = -Infinity;
  let photo = false;
  let toastTimer = 0, idleTimer = 0, dawnTimer = 0;
  let nightSince = null, lastT = null;

  function syncSound() {
    const state = sound.state();   // 'on' | 'off' | 'waiting' (no click yet) | 'none'
    put('soundState', state, () => {
      const tip = { on: 'Sound on · M', off: 'Sound off · M', waiting: 'Turn sound on · M', none: 'Sound is not available' }[state];
      el.sound.innerHTML = icon(state === 'on' ? 'on' : 'off');
      el.sound.dataset.tip = tip;
      el.sound.setAttribute('aria-label', tip.split(' · ')[0]);
      el.sound.setAttribute('aria-pressed', String(state === 'on'));
      el.sound.disabled = state === 'none';
    });
  }

  /**
   * The clock button: draw up at every platform for a minute, or run straight through. It is a latch, so the
   * button shows which way it is set rather than what pressing it will do.
   */
  function syncStops() {
    if (!stops) return;
    const on = !!stops.on();
    put('stops', on, (v) => {
      const tip = v ? 'Stop at stations: on · T' : 'Stop at stations · T';
      el.stops.innerHTML = icon('stops');
      el.stops.dataset.tip = tip;
      el.stops.setAttribute('aria-label', v ? 'Stop at stations, on' : 'Stop at stations, off');
      el.stops.setAttribute('aria-pressed', String(v));
    });
  }

  /** The sky stops changing once it is fully dark, but time does not: count the seconds it has held there. */
  function nightSeconds(t, now) {
    if (t < 0.999) { nightSince = null; return 0; }
    nightSince ??= now;
    return (now - nightSince) / 1000;
  }

  function refresh(now = performance.now()) {
    const ride = read();
    // A new day starts in the dark of a tunnel: let the clock fade out and back rather than snap back two hours.
    if (lastT !== null && ride.t < lastT - 0.5) {
      el.sky.classList.add('gl-dawn');
      clearTimeout(dawnTimer);
      dawnTimer = setTimeout(() => el.sky.classList.remove('gl-dawn'), 900);
    }
    lastT = ride.t;
    const night = nightSeconds(ride.t, now);
    text('time', clockAt(ride.t, night));
    text('phase', phaseAt(ride.t, night));
    text('weather', weatherAt(ride.stars, ride.valley));
    const station = nextStation(ride.sFront);
    text('name', station.name);
    text('distance', distanceText(station.distance));
    put('progress', station.progress.toFixed(3), (v) => el.approach.style.setProperty('--at', v));
    const kmh = Math.round(ride.speed * 3.6);
    text('kmh', String(kmh));
    put('gauge', (ride.speed / topSpeed).toFixed(3), (v) => el.gauge.style.setProperty('--at', v));
    syncSound();
    syncStops();
  }

  function wake() {
    document.body.classList.remove('gl-idle');
    clearTimeout(idleTimer);
    if (photo) idleTimer = setTimeout(() => document.body.classList.add('gl-idle'), 1600);
  }

  function setPhoto(on) {
    if (photo === on) return;
    photo = on;
    document.body.classList.toggle('photo', on);
    clearTimeout(toastTimer);
    toast.classList.toggle('show', on);
    if (on) toastTimer = setTimeout(() => toast.classList.remove('show'), 2400);
    else last = -Infinity;
    wake();
  }
  addEventListener('pointermove', () => { if (photo) wake(); });

  // A button press is not a drag on the scene, and a focused button must not swallow the ride's keys.
  const press = (button, act) => {
    button.addEventListener('pointerdown', (e) => e.stopPropagation());
    button.addEventListener('click', (e) => {
      act();
      if (e.detail > 0) button.blur();
    });
  };
  press(el.photo, () => { onGesture(); setPhoto(true); });
  press(el.sound, () => { sound.toggle(); syncSound(); });
  press(el.stops, () => { if (stops) { stops.toggle(); syncStops(); } });

  return {
    update(now) {
      syncCabKey();   // every frame, so that it answers the key at once
      // Nothing is on screen in director or photo mode, so nothing is worked out.
      if (photo || now - last < 100 || document.body.classList.contains('director')) return;
      last = now;
      refresh(now);
    },
    /** Fades in after the opening frame has had a moment to itself. */
    show(delay = 2200) {
      refresh();
      setTimeout(() => root.classList.add('show'), delay);
    },
    setPhoto,
    togglePhoto() { setPhoto(!photo); },
    get photo() { return photo; },
  };
}
