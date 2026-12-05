// Station stops. With the mode on, the engine runs on to the next platform, draws up, stands for a minute
// and pulls away again. It takes the speed only while a stop is in hand; between stations the throttle
// works exactly as before.

const APPROACH = 800;   // the brakes come on this far before the stop mark, metres
const EASE = 0.62;      // the draw-up runs down along d / APPROACH to this power: the brake is at its firmest
                        // as it comes on and eases away towards the mark, so the engine rolls to a stand
const PULL = 0.6;       // the weight pulling away again, m/s²
const DRAW_UP = 6;      // the front buffer draws up this far short of the middle of the platform, metres
const DWELL = 60;       // the minute at the platform, seconds
const WHISTLE = 10;     // the driver sounds the departure call this long before the brakes come off, seconds
const STOPPED = 0.05;   // close enough to the mark to call the engine stopped, metres
const ROOM = 40;        // spare line beyond the approach before a station is taken on, metres

export function createStationStop({ layout, terrain, track }, { cruise = 18, onWhistle = null } = {}) {
  let on = false;
  let stop = null;      // the platform in hand: s is where the front buffer comes to a stand
  let phase = 'run';    // 'run' | 'brake' | 'dwell' | 'pull'
  let waiting = 0;      // seconds stood at the platform so far
  let running = cruise; // the speed the engine was making when it began to brake
  let ahead = null;     // the next platform, kept until the train has left it
  let before = NaN;     // where the engine was when that platform was looked up
  let approachEntered = false; // whether the draw-up has begun for the stop in hand
  let lastS = NaN;
  let sounded = false;  // the departure call has been given for the stop in hand

  function release() {
    stop = null;
    phase = 'run';
    waiting = 0;
    sounded = false;
    ahead = null;
    approachEntered = false;
  }

  /** The speed the draw-up wants with d metres still to run. */
  function drawUpSpeed(d) {
    if (d >= APPROACH) return running;
    return d <= 0 ? 0 : running * Math.pow(d / APPROACH, EASE);
  }

  /** The first station with the whole approach left in front of it. */
  function nextStation(sFront) {
    if (ahead && ahead.s - sFront > -400 && Math.abs(sFront - before) < 300) {
      before = sFront;
      return ahead;
    }
    // The whole approach must lie ahead, so the brakes are never wanted the moment the platform is taken on.
    const room = APPROACH + ROOM;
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
    // A composed shot or a director cut can carry the train elsewhere; there is no stop in hand on the new
    // stretch of line. The stop is given up, and the ride is set going again at the speed it was making
    // before the brakes came on: a camera must never leave her standing, or crawling, out in the open.
    // The ride itself never covers more than speed * dt in a frame, however fast the clock is running.
    if (Math.abs(sFront - lastS) > speed * dt * 1.5 + 5) {
      const carry = on && stop ? Math.max(cruise, running) : null;
      release();
      lastS = sFront;
      if (carry !== null) return carry;
    }
    lastS = sFront;
    if (!on) return null;
    if (!stop) {
      stop = nextStation(sFront);
      phase = 'brake';
      running = Math.max(cruise, speed);
      approachEntered = false;
    }

    if (phase === 'brake') {
      const d = stop.s - sFront;
      // Far out on the approach the line is still free: the throttle works and the speed is not held.
      // running tracks whatever the engine is making, so the draw-up begins from that speed.
      if (d > APPROACH) {
        running = Math.max(cruise, speed);
        approachEntered = false;
        return null;
      }
      if (!approachEntered) {
        approachEntered = true;
        running = Math.max(cruise, speed);
      }
      if (d <= STOPPED) {
        phase = 'dwell';
        waiting = 0;
        sounded = false;
        return 0;
      }
      // Hold the engine to the draw-up: line speed until the brakes are due, then a run down that is at its
      // firmest the moment the brake comes on and eases away towards the mark. Asking for the speed twice
      // allows for the travel of this frame, so the last one comes to a stand on the mark rather than
      // throwing away whatever speed was left there.
      const want = drawUpSpeed(d - drawUpSpeed(d) * dt);
      return speed < want
        ? Math.min(want, speed + PULL * dt)   // rolling up to it, e.g. after the mode is switched on at rest
        : want;                               // and the platform has the speed once it is on the draw-up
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
    /** True while the engine is inside the approach: the platform, not the throttle, has the speed. */
    get holdsSpeed() { return on && !!stop && phase === 'brake' && stop.s - lastS <= APPROACH; },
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
