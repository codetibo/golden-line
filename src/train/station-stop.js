// Station stops. With the mode on, the engine runs on to the next platform, draws up, stands for a minute
// and pulls away again. It takes the speed only while a stop is in hand; between stations the throttle
// works exactly as before.

const BRAKE = 0.7;     // service braking, m/s²
const PULL = 0.6;      // and the same weight pulling away again
const CREEP = 0.5;     // the last few metres onto the platform are taken at this crawl, m/s
const DRAW_UP = 6;     // the front buffer draws up this far short of the middle of the platform, metres
const DWELL = 60;      // the minute at the platform, seconds
const WHISTLE = 10;    // the driver sounds the departure call this long before the brakes come off, seconds
const STOPPED = 0.05;  // close enough to the mark to call the engine stopped, metres
const ROOM = 40;       // spare line beyond the braking distance before a station is taken on, metres

export function createStationStop({ layout, terrain, track }, { cruise = 18, onWhistle = null } = {}) {
  let on = false;
  let stop = null;      // the platform in hand: s is where the front buffer comes to a stand
  let phase = 'run';    // 'run' | 'brake' | 'dwell' | 'pull'
  let waiting = 0;      // seconds stood at the platform so far
  let running = cruise; // the speed the engine was making when it began to brake
  let ahead = null;     // the next platform, kept until the train has left it
  let before = NaN;     // where the engine was when that platform was looked up
  let lastS = NaN;
  let sounded = false;  // the departure call has been given for the stop in hand

  function release() {
    stop = null;
    phase = 'run';
    waiting = 0;
    sounded = false;
    ahead = null;
  }

  /** The first station with enough line left in front of it for the speed the engine is carrying. */
  function nextStation(sFront, speed) {
    if (ahead && ahead.s - sFront > -400 && Math.abs(sFront - before) < 300) {
      before = sFront;
      return ahead;
    }
    const room = Math.max(80, (speed * speed) / (2 * BRAKE) + ROOM);
    let seg = layout.nextOfType('town', track.zOfS(sFront) - 60);
    for (;;) {
      const station = terrain.features(seg).plan.station;
      const s = track.sOfZ(station.zc - DRAW_UP);
      if (s - sFront >= room) {
        ahead = { s };
        break;
      }
      seg = layout.nextOfType('town', seg.zc + 1);
    }
    before = sFront;
    return ahead;
  }

  /**
   * Call once a frame, before the ride moves. It hands back the speed the ride should carry while a stop
   * is in hand, or null when the ride's own throttle is to be left alone.
   */
  function update(dt, sFront, speed) {
    // A composed shot can carry the train elsewhere; there is no stop in hand on the new stretch of line.
    // The ride itself never covers more than speed * dt in a frame, however fast the clock is running.
    if (Math.abs(sFront - lastS) > speed * dt * 1.5 + 5) release();
    lastS = sFront;
    if (!on) return null;
    if (!stop) {
      stop = nextStation(sFront, speed);
      phase = 'brake';
      running = Math.max(cruise, speed);
    }

    if (phase === 'brake') {
      const d = stop.s - sFront;
      if (d <= CREEP * dt + STOPPED) {
        phase = 'dwell';
        waiting = 0;
        sounded = false;
        return 0;
      }
      // The curve brings the engine to a stand exactly on the mark. Away from the platform it lies above
      // the running speed and has no say; near it the engine is held to it, however hard it is driven.
      const desired = Math.min(Math.sqrt(2 * BRAKE * d), running);
      const next = speed < desired
        ? Math.min(desired, speed + PULL * dt)   // rolling up to it, e.g. after the mode is switched on at rest
        : Math.max(desired, speed - BRAKE * dt); // and braking onto it
      return Math.max(next, Math.min(CREEP, desired + CREEP));
    }

    if (phase === 'dwell') {
      waiting += dt;
      // Ten seconds' notice, once, so the platform knows the engine is about to go.
      if (!sounded && waiting >= DWELL - WHISTLE) {
        sounded = true;
        onWhistle?.();
      }
      if (waiting < DWELL) return 0;
      phase = 'pull';
      return 0;
    }

    // Pull away: back up to the speed it was running at when it began to brake.
    if (speed >= running) {
      release();
      return null;
    }
    return Math.max(speed, Math.min(running, speed + PULL * dt));
  }

  return {
    update,
    get enabled() { return on; },
    setEnabled(value) {
      on = !!value;
      if (!on) release();
    },
    toggle() {
      this.setEnabled(!on);
      return on;
    },
  };
}
