// Owns the camera. Manual mode holds one rig and lets the mouse look around; director mode cuts between
// rigs every 6–10 seconds like a film editor, jumping down the line when the next view needs somewhere else.
import * as THREE from 'three/webgpu';
import { Rng } from '../core/rng.js';
import { clamp } from '../core/math.js';

const ROTATION = ['drone', 'trackside', 'bridge', 'interior', 'tunnel', 'drone', 'trackside', 'interior'];
const MAX_WAIT = 7;   // seconds to wait for the destination to stream in before giving up
const STANDING = 0.5; // m/s below which the ride counts as standing at a platform

export function createCameraman({ camera, shots, streamer, world, seed = 11 }) {
  const rng = new Rng(seed);
  const { track } = world;
  const out = { position: new THREE.Vector3(), target: new THREE.Vector3(), up: new THREE.Vector3(0, 1, 0), fov: 40, near: 0.5, roll: 0 };
  const truePosition = new THREE.Vector3();
  const look = { yaw: 0, pitch: 0, targetYaw: 0, targetPitch: 0 };

  let rig = null;          // running shot instance
  let rigId = 'drone';
  let elapsed = 0;
  let duration = 9;
  let director = false;
  let plan = null;         // director: next shot { id, teleport: s|null }
  let pending = null;      // a jump that is waiting for the world to arrive
  let wantLater = null;    // a shot of a place, asked for while the train stood: taken once it is under way
  let rotationAt = 0;
  let cutCount = 0;
  const listeners = { cut: [], jump: [] };

  function begin(ctx, id, opts = {}) {
    rigId = id;
    rig = shots.list[id].create(ctx, opts.seed !== undefined ? new Rng(opts.seed) : rng, opts);
    elapsed = 0;
    const spec = shots.list[id];
    duration = rng.range(spec.minTime, spec.maxTime);
    look.yaw = look.pitch = look.targetYaw = look.targetPitch = 0;
    cutCount++;
    for (const fn of listeners.cut) fn(id, rig);
  }

  /** Send the train somewhere else, cutting only once that place has streamed in. */
  function travelThenBegin(ctx, id, s, opts) {
    pending = { id, s, z: track.zOfS(s), opts, waited: 0 };
    streamer.setFocus(track.zOfS(ctx.sFront), pending.z);
  }

  function cutTo(ctx, id, opts = {}, teleportS = null) {
    const spec = shots.list[id];
    if (teleportS === null && !spec.fits(ctx) && !opts.force) {
      const s = spec.place(ctx);
      if (s !== null) { travelThenBegin(ctx, id, s, opts); return; }
    }
    if (teleportS !== null) { travelThenBegin(ctx, id, teleportS, opts); return; }
    begin(ctx, id, opts);
  }

  function nextInRotation() {
    const id = ROTATION[rotationAt % ROTATION.length];
    rotationAt++;
    return id;
  }

  /** Decide the shot after this one, early enough to preload wherever it takes place. */
  function makePlan(ctx) {
    let id = nextInRotation();
    if (id === rigId) id = nextInRotation();
    const spec = shots.list[id];
    const later = { sFront: ctx.sFront + ctx.speed * duration, speed: ctx.speed };
    // A tunnel exit or viaduct coming up on its own is better than jumping: time the cut to it.
    for (const natural of ['tunnel', 'bridge']) {
      if (natural === rigId) continue;
      const start = shots.list[natural].naturalStart({ sFront: ctx.sFront, speed: ctx.speed });
      if (start === null || ctx.speed < 5) continue;
      const wait = (start - ctx.sFront) / ctx.speed;
      if (wait > 5.6 && wait < 10.8) {
        duration = wait;
        if (natural !== id) rotationAt--;
        plan = { id: natural, teleport: null };
        return;
      }
    }
    if (spec.fits(later)) { plan = { id, teleport: null }; return; }
    const s = spec.place(later);
    plan = { id, teleport: s };
    if (s !== null) streamer.setFocus(track.zOfS(ctx.sFront), track.zOfS(s));
  }

  function directorCut(ctx) {
    const chosen = plan || { id: nextInRotation(), teleport: null };
    plan = null;
    const spec = shots.list[chosen.id];
    if (spec.fits(ctx)) { cutTo(ctx, chosen.id, {}, null); return; }
    const s = chosen.teleport ?? spec.place(ctx);
    if (s !== null && s > ctx.sFront - 5) { travelThenBegin(ctx, chosen.id, s, {}); return; }
    cutTo(ctx, shots.list.interior.fits(ctx) ? 'interior' : 'drone', { force: true }, null);
  }

  return {
    get director() { return director; },
    get shotId() { return rigId; },
    /** The camera asked for: it differs from `shotId` only while the train is on its way to where it works. */
    get targetId() { return pending?.id ?? rigId; },
    get rig() { return rig; },
    get cuts() { return cutCount; },
    get travelling() { return !!pending; },
    truePosition,
    on(event, fn) { listeners[event].push(fn); },

    start(ctx, id, opts) { wantLater = null; begin(ctx, id, { ...opts, force: true }); },

    setDirector(ctx, on) {
      director = on;
      plan = null;
      if (on) {
        pending = null;
        wantLater = null;
        rotationAt = 0;
        const id = nextInRotation();
        if (id !== rigId) cutTo(ctx, id);
        else { elapsed = 0; duration = rng.range(7, 9); }
      }
    },

    /** Manual camera keys. Pressing the current key again recomposes the shot. */
    select(ctx, id) {
      director = false;
      plan = null;
      pending = null;
      // A camera change never tows a standing train away from where it stands: the platform would be lost,
      // and a stop given up at a stand would leave the ride parked. A view of a place on the line (a viaduct,
      // a tunnel mouth) waits until the train is under way again; every other view is taken here and now.
      if (ctx.speed < STANDING && !shots.list[id].fits(ctx)) {
        wantLater = shots.list[id].needsSite ? id : null;
        if (!wantLater) begin(ctx, id, { force: true });
        return !!wantLater;   // a view of a place on the line is waiting for the departure
      }
      wantLater = null;
      cutTo(ctx, id);
      return false;
    },

    /** Used by the capture tools to compose an exact shot. */
    compose(ctx, id, opts) { director = false; pending = null; plan = null; wantLater = null; begin(ctx, id, { ...opts, force: true }); },

    addLook(dx, dy) {
      if (!rig || director) return;
      look.targetYaw = clamp(look.targetYaw - dx, -rig.look.yaw, rig.look.yaw);
      look.targetPitch = clamp(look.targetPitch - dy, -rig.look.pitch, rig.look.pitch);
    },

    /**
     * Advances the active rig. Returns { jumpTo } when the train must move before this frame is drawn.
     */
    update(ctx, dt) {
      let jumpTo = null;
      if (pending) {
        pending.waited += dt;
        if (streamer.isReady(pending.z, 420, 1000) || pending.waited > MAX_WAIT) {
          const { id, s, opts } = pending;
          pending = null;
          jumpTo = s;
          ctx = { ...ctx, sFront: s };
          ctx.apply(s);
          streamer.setFocus(track.zOfS(s));
          begin(ctx, id, { ...opts, force: true });
          for (const fn of listeners.jump) fn(s);
        }
      }
      elapsed += dt;
      // The place a camera asked for while the train stood can be had now that she is under way.
      if (wantLater && !pending && ctx.speed >= STANDING) {
        const id = wantLater;
        wantLater = null;
        cutTo(ctx, id);
      }
      if (director && !pending) {
        if (!plan && elapsed > 0.6) makePlan(ctx);
        if (elapsed >= duration) directorCut(ctx);
      }
      if (!director && !pending && rigId === 'trackside' && rig.rearm?.(ctx)) elapsed = 0;
      if (!pending) streamer.setFocus(...(plan && plan.teleport !== null ? [track.zOfS(ctx.sFront), track.zOfS(plan.teleport)] : [track.zOfS(ctx.sFront)]));
      return { jumpTo };
    },

    /** Run after the train has been placed for this frame. */
    frame(ctx, dt, originZ) {
      out.up.set(0, 1, 0);
      out.roll = 0;
      rig.update(ctx, dt, elapsed, out);
      truePosition.copy(out.position);
      camera.position.set(out.position.x, out.position.y, out.position.z - originZ);
      camera.up.copy(out.up);
      camera.lookAt(out.target.x, out.target.y, out.target.z - originZ);
      const k = 1 - Math.exp(-dt * 14);
      look.yaw += (look.targetYaw - look.yaw) * k;
      look.pitch += (look.targetPitch - look.pitch) * k;
      if (look.yaw || look.pitch) {
        camera.rotateOnWorldAxis(out.up, look.yaw);
        camera.rotateX(look.pitch);
      }
      if (out.roll) camera.rotateZ(out.roll);
      if (Math.abs(camera.fov - out.fov) > 0.01 || Math.abs(camera.near - out.near) > 1e-4) {
        camera.fov = out.fov;
        camera.near = out.near;
        camera.updateProjectionMatrix();
        return true;
      }
      return false;
    },
  };
}
