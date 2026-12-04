// Turns the ride's frame data into sound. Works with a live AudioContext or an OfflineAudioContext, so
// the whole soundtrack can be rendered and measured without ears.
import { CAMERA_COACH } from '../train/consist.js';
import { TUNNEL_CROWN } from '../world/config.js';
import { smoothstep, clamp } from '../core/math.js';
import { createGraph } from './graph.js';
import { createListener, attenuate, ramp } from './spatial.js';
import { random as seeded } from './dsp.js';
import { createRails } from './layers/rails.js';
import { createLoco } from './layers/loco.js';
import { createRolling } from './layers/rolling.js';
import { createWhistle } from './layers/whistle.js';
import { createAmbience } from './layers/ambience.js';
import { createCabin } from './layers/cabin.js';

const MASTER_LEVEL = 0.92;
const BIAS = -0.012;           // the two master compressors look 6 ms ahead each
// How far the audio clock may run ahead of the ride's clock (stalls) or behind it (frames stepped
// faster than real time).
const CATCH_UP = 0.035;        // a stalled frame: step straight to the audio clock
const LOST = 2.0;              // a long freeze: drop what was queued and start again. Raised so a slow machine's
                        // late frames are treated as stalls (requeued) rather than resyncs (dropped), keeping the sound alive
const RACING = -0.06;          // tools stepping the ride without letting time pass

export function createEngine(audio, { bank, world, consist, output = audio.destination, seed = 7, clock = () => audio.currentTime, record = null, deferImpulses = false }) {
  const graph = createGraph(audio, output, bank);
  if (!deferImpulses) for (const job of graph.impulseJobs) job();
  const random = seeded(seed);
  const { track, terrain, layout } = world;
  const shared = { world, consist, random, record };

  const rails = createRails(graph, shared);
  const loco = createLoco(graph, shared);
  const rolling = createRolling(graph, shared);
  const whistle = createWhistle(graph, shared);
  const ambience = createAmbience(graph, shared);
  const cabin = createCabin(graph, shared);
  const listener = createListener();

  const S = {
    now: 0, T: 0, bias: BIAS, dt: 0, sFront: 0, v: 0, accel: 0, grade: 0, curvature: 0, lastCurvature: null,
    listener, interior: false, cameraBack: 0, tunnel: 0, bridge: 0, hidden: new Array(consist.vehicles.length).fill(1),
    t: 0, biome: { viaduct: 0, lake: 0, tunnel: 0, pine: 0, town: 0 }, forest: 0.2, openFields: 1, height: 6, stationNear: 0,
    tau: 0.06, fresh: true, running: false, onOwnJoint: cabin.onJoint,
  };

  let gameClock = null;
  let previous = null;           // { sFront, speed, curvature }
  let pendingJump = false;
  let pendingCut = null;
  let hold = 0;
  let fastUntil = 0;
  let nextSurvey = 0;
  let welcomed = false;
  let resyncs = 0;

  /** The slower questions about the surroundings, asked a few times a second. */
  function survey() {
    const camZ = listener.z;
    const biome = terrain.biomeAt(camZ);
    for (const key of Object.keys(S.biome)) S.biome[key] = biome[key];
    S.forest = clamp(Math.max(biome.pine, biome.tunnel * 0.85, 0.28 * (1 - biome.viaduct)), 0, 1);
    S.openFields = 1 - clamp(Math.max(biome.pine, biome.tunnel, biome.town, biome.viaduct * 0.5), 0, 1);
    S.height = clamp(listener.y - terrain.height(listener.x, camZ, false), 0, 200);

    S.stationNear = 0;
    const z = track.zOfS(S.sFront);
    for (const seg of layout.inRange(z - 400, z + 450)) {
      if (seg.type !== 'town') continue;
      const ahead = track.sOfZ(terrain.features(seg).plan.station.zc) - S.sFront;
      S.stationNear = Math.max(S.stationNear, smoothstep(340, 170, ahead) * smoothstep(-70, 0, ahead));
    }
  }

  /**
   * How much of a vehicle inside a tunnel reaches a listener outside it (1 = all). It falls off smoothly
   * with the depth behind the portal that faces the camera, so nothing ever switches.
   */
  function throughTheMouth(v, [a, b]) {
    const z = listener.z;
    if (z > a && z < b) {
      const inBore = Math.abs(listener.x - track.X(z)) < 6.2 && listener.y - track.Y(z) < TUNNEL_CROWN + 0.5;
      return inBore ? 1 : 0.22;                          // otherwise the camera is up on the hill itself
    }
    const portal = z <= a ? a : b;
    const depth = Math.abs(v.position.z - portal);
    const aside = Math.abs(listener.x - track.X(portal));
    const buried = smoothstep(3, 60, depth);
    return Math.max(0.22, (1 - 0.74 * buried) * (1 - 0.3 * smoothstep(8, 45, aside) * smoothstep(0, 14, depth)));
  }

  function update(frame) {
    const now = clock();
    const dt = frame.dt;
    const speed = dt > 0 ? frame.speed : 0;         // a frozen ride is a silent one

    // ---- what kind of frame is this: continuous, a cut, or a jump down the line?
    let jumped = pendingJump || previous === null;
    if (!jumped && Math.abs(frame.sFront - previous.sFront - frame.speed * dt) > 5) jumped = true;
    let resync = false;
    let stalled = false;
    if (gameClock === null || jumped) gameClock = now;
    else {
      gameClock += dt;
      const error = now - gameClock;
      if (error > LOST || error < RACING) { gameClock = now; resync = true; resyncs++; }
      // The ride clamps its time step, so time lost to a stalled frame never comes back: take it at once.
      else if (error > CATCH_UP) { gameClock = now; stalled = true; }
      // Otherwise follow the audio clock gently: its coarse steps must not shake the rhythm.
      else gameClock += error * 0.04;
    }
    const cutId = pendingCut;
    const cut = cutId !== null;
    pendingJump = false;
    pendingCut = null;

    S.now = now;
    S.T = gameClock;
    S.dt = dt;
    S.sFront = frame.sFront;
    S.interior = !!frame.interior;
    S.t = frame.params.t;
    S.fresh = jumped;

    if (jumped || resync || cut) {
      rails.cancel(now);
      loco.cancel(now);
      rails.reset(frame.sFront);
      loco.reset(frame.sFront);
      // After a break in time, wait for the two clocks to agree before queueing anything new.
      if (jumped || resync) hold = now + 0.025;
    } else if (stalled) {
      rails.requeue(now);
      loco.requeue(now);
    }
    if (jumped || cut) {
      listener.cut();
      fastUntil = now + 0.3;
      nextSurvey = 0;
    }
    if (jumped && previous !== null) whistle.teleport(now);
    S.tau = now < fastUntil ? 0.018 : 0.06;

    const accel = !previous || jumped || dt < 1e-4 ? 0 : clamp((frame.speed - previous.speed) / dt, -12, 12);
    S.accel = jumped ? 0 : S.accel + (accel - S.accel) * (1 - Math.exp(-dt / 0.35));
    S.v = speed;

    S.grade = consist.vehicles[0].forward.y;
    S.lastCurvature = jumped || !previous ? null : previous.curvature;
    S.curvature = consist.vehicles[CAMERA_COACH].curvature;
    listener.update(frame);

    if (S.interior) {
      const coach = consist.vehicles[CAMERA_COACH];
      const localZ = (listener.x - coach.position.x) * coach.forward.x + (listener.y - coach.position.y) * coach.forward.y + (listener.z - coach.position.z) * coach.forward.z;
      S.cameraBack = coach.front + coach.length / 2 - localZ;
    }

    // ---- tunnels and bridges, vehicle by vehicle
    const camBore = frame.tunnelFactor;
    S.tunnel = jumped || cut ? camBore : S.tunnel + (camBore - S.tunnel) * (1 - Math.exp(-dt / 0.14));
    let onBridge = 0, nearBore = 0, nearest = 1e9;
    for (const v of consist.vehicles) {
      const line = terrain.lineStateAt(v.position.z);
      if (line.bridge) onBridge++;
      const d = Math.hypot(v.position.x - listener.x, v.position.y - listener.y, v.position.z - listener.z);
      nearest = Math.min(nearest, d);
      if (line.tunnel) {
        nearBore = Math.max(nearBore, attenuate(d, 75, 1.7));
        const outside = throughTheMouth(v, line.span);
        S.hidden[v.index] = outside + (1 - outside) * smoothstep(0, 0.35, camBore);
      } else S.hidden[v.index] = 1 - 0.5 * camBore;
    }
    const bridgeNow = onBridge / consist.vehicles.length;
    S.bridge = jumped ? bridgeNow : S.bridge + (bridgeNow - S.bridge) * (1 - Math.exp(-dt / 0.45));

    if (now >= nextSurvey) {
      nextSurvey = now + 0.25;
      survey();
    }

    // ---- the acoustics around the listener
    const echoing = Math.max(S.tunnel, camBore < 0.5 ? nearBore * 0.55 : 0);
    ramp(graph.tunnelSend.gain, 0.85 * echoing, now, S.tau * 1.5);
    ramp(graph.tunnelReturn.gain, 0.78 * clamp(echoing * 1.5, 0, 1), now, jumped || cut ? 0.03 : 0.18);
    // From far across a valley, more of what arrives has bounced off the other side.
    const across = 0.16 + 0.55 * smoothstep(60, 300, nearest);
    ramp(graph.trainValley.gain, across * Math.max(S.bridge, S.biome.viaduct * 0.45) * (S.interior ? 0.4 : 1) * (1 - S.tunnel), now, 0.2);

    const glass = S.interior;
    ramp(graph.extLP.frequency, glass ? 1150 + 600 * S.tunnel : 19000, now, S.tau);
    ramp(graph.extGain.gain, glass ? 0.43 + 0.13 * S.tunnel : 1, now, S.tau);
    ramp(graph.ambLP.frequency, glass ? 1500 - 700 * S.tunnel : 18000 * (330 / 18000) ** (S.tunnel ** 0.7), now, S.tau);
    ramp(graph.ambGain.gain, glass ? 0.5 : 1, now, S.tau);

    S.running = speed > 0.35 && now >= hold;
    rails.update(S);
    loco.update(S);
    rolling.update(S);
    cabin.update(S);
    ambience.update(S);
    whistle.update(S);
    if (cut) whistle.cut(cutId, S);
    if (!welcomed && S.running) {
      welcomed = true;
      whistle.welcome(S);
    }

    previous = { sFront: frame.sFront, speed: frame.speed, curvature: S.curvature };
  }

  return {
    graph,
    state: S,
    update,
    jump() { pendingJump = true; },
    cut(id) { pendingCut = id ?? ''; },
    /** Master fade, 0..1 (mute, tab hidden). */
    setLevel(value, tau = 0.08) {
      const now = clock();
      graph.master.gain.cancelScheduledValues(now);
      graph.master.gain.setTargetAtTime(value * MASTER_LEVEL, now, tau);
    },
    whistle(kind = 'viaduct', delay = 0.1) { whistle.play(kind, delay, S); },
    bird(species, delay = 0.05) { ambience.sing(species, S, delay); },
    stats: () => ({
      clacks: rails.scheduled, chuffs: loco.scheduled, whistles: whistle.calls, liveClacks: rails.live, resyncs,
      effort: loco.state.effort, tunnel: S.tunnel, bridge: S.bridge, interior: S.interior, speed: S.v,
    }),
    axles: rails.axles,
  };
}
