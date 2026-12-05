// The five cinematic rigs and the driver's view. Each one knows when the world suits it (`fits`), where to send
// the train if it does not (`place`), and how to move while it is on screen (`create(...).update`).
// All positions are true world coordinates; the cameraman applies the floating origin.
import * as THREE from 'three/webgpu';
import { clamp, lerp, smoothstep, smootherstep } from '../core/math.js';
import { CAMERA_COACH, COACH, RAIL_JOINT, VEHICLE_SPECS } from '../train/consist.js';
import { TUNNEL_CROWN, MILE_QUARTER, POLE_SPACING } from '../world/config.js';
import { hashFloat } from '../core/rng.js';

const f = {};
const p = new THREE.Vector3();
const probeA = new THREE.Vector3(), probeB = new THREE.Vector3();
const STANDING = 0.5;   // m/s below which the engine counts as standing at a platform

export function createShots({ world, consist }) {
  const { track, terrain, layout, noise } = world;

  const lineAt = (s) => terrain.lineStateAt(track.zOfS(s));

  function inTunnelBetween(s0, s1, step = 24) {
    for (let s = s0; s <= s1; s += step) if (lineAt(s).tunnel) return true;
    return lineAt(s1).tunnel;
  }

  /** True when no ground rises into the sight line. */
  function lineClear(from, to, margin = 1.2, samples = 26) {
    for (let i = 1; i < samples; i++) {
      const t = i / samples;
      const x = lerp(from.x, to.x, t), y = lerp(from.y, to.y, t), z = lerp(from.z, to.z, t);
      if (terrain.height(x, z, false) > y - margin * (1 - t)) return false;
    }
    return true;
  }

  /** Extra height needed to clear a forest canopy at (x, z). */
  function canopyAt(z) {
    const b = terrain.biomeAt(z);
    return Math.max(b.pine, b.tunnel * 0.8) * 13;
  }

  /** The station whose platform the front buffer is standing in, or null. */
  function stationAt(s) {
    const z = track.zOfS(s);
    for (const seg of layout.inRange(z - 160, z + 160)) {
      if (seg.type !== 'town') continue;
      const st = terrain.features(seg).plan.station;
      const half = st.platformLen / 2;
      if (s > track.sOfZ(st.zc - half) && s < track.sOfZ(st.zc + half)) return st;
    }
    return null;
  }

  // The platform in hand while the engine stands, looked up again only after it has moved a little.
  let platformSeen = { at: NaN, station: null };
  function platformAt(s, speed) {
    if (speed >= STANDING) return null;
    if (!(Math.abs(s - platformSeen.at) < 25)) platformSeen = { at: s, station: stationAt(s) };
    return platformSeen.station;
  }

  /**
   * Which of a vehicle's two sides the platform is on: +1 for its own +x, -1 for the other. The point given
   * is tried at both sides, and the one nearer the platform is the side to be on.
   */
  function platformSide(index, lx, ly, lz, station) {
    const x = track.X(station.zc) + station.side * 4.6;
    consist.localToWorld(index, lx, ly, lz, probeA);
    consist.localToWorld(index, -lx, ly, lz, probeB);
    return Math.abs(probeA.x - x) <= Math.abs(probeB.x - x) ? 1 : -1;
  }

  function nextSegment(type, z, accept) {
    let from = z;
    for (let i = 0; i < 6; i++) {
      const seg = layout.nextOfType(type, from);
      if (!accept || accept(seg)) return seg;
      from = seg.zc + 1;
    }
    return null;
  }

  // ---------------------------------------------------------------- drone chase
  // Two ways of flying. A composed take (`place` given: the opening) rides behind the engine and holds it
  // and the horizon on chosen marks. Every other take chases from the front quarter, 30 to 45 degrees off
  // square and drifting about that angle, so the line runs diagonally across the frame with the engine
  // nearest, on a third, and the coaches running back into the country behind it.
  const CHASE_ANCHOR = 5;                    // metres behind the front buffer: the point held on the third
  const drone = {
    id: 'drone', label: 'Drone chase', minTime: 7, maxTime: 10,
    fits: (c) => !inTunnelBetween(c.sFront - 90, c.sFront + c.speed * 10 + 45),
    place(c) {
      for (let s = c.sFront + 260; s < c.sFront + 6000; s += 70) if (drone.fits({ sFront: s, speed: c.speed })) return s;
      return null;
    },
    create(c, rng, opts = {}) {
      const side = opts.side ?? (rng.chance(0.7) ? -1 : 1);   // -1 is the shadow side: long shadows come toward the lens
      const place = opts.place ?? null;                       // [engine x, horizon y] at the start and end of the move
      // composed take: where the lens rides, as metres behind the engine's front, sideways and up
      const back = opts.back ?? 13;
      const lat = [opts.lat0 ?? 19, opts.lat1 ?? 17];
      const up = [opts.up0 ?? 4.5, opts.up1 ?? 4];
      const along = [opts.along0 ?? -15.5, opts.along1 ?? -18];
      // chase: angle off square (degrees), distance, height as a share of the distance, the engine's mark
      const swing = [opts.yaw0 ?? rng.range(33, 42), 0];
      swing[1] = opts.yaw1 ?? clamp(swing[0] + rng.range(-6, 6), 32, 43);
      const reach = [opts.dist0 ?? rng.range(37, 47), 0];
      reach[1] = opts.dist1 ?? reach[0] * rng.range(0.9, 1.07);
      const rise = opts.rise ?? rng.range(0.215, 0.285);
      const markX = opts.markX ?? rng.range(0.63, 0.68);
      const markY = opts.markY ?? rng.range(0.62, 0.67);
      const fov = opts.fov ?? rng.range(32, 37);
      const seed = rng.range(0, 100);
      const clear = opts.clear ?? 5.5;       // lowest the lens may ride over the ground
      const crop = opts.crop ?? 0;           // composed take: crop this tall must never hide the running gear
      const sight = opts.sight ?? 3.2;       // how well the ground must clear the line of sight
      const aim = new THREE.Vector3();
      let lift = null;
      // A pole whose wires are too fine to see stood by the engine like a stake, so a chase leaves the
      // telegraph line out over the ground it covers. It is whole again as soon as the view cuts away.
      const z0 = track.zOfS(c.sFront);
      const clearPoles = opts.clearPoles ?? (place ? null : [z0 - 320, z0 + c.speed * 12 + 160]);
      return {
        look: { yaw: Math.PI, pitch: 0.9 },
        clearPoles,
        update(ctx, dt, t, out) {
          const u = 0.5 - 0.5 * Math.cos(Math.PI * clamp(t / 11, 0, 1));
          const drift = Math.max(0, t - 11);
          // A composed take is only known to be safe where it was composed. Left running (manual mode), it
          // climbs, swings out and drops back to an ordinary chase, clear of platforms, roofs and trees,
          // with the whole engine in the frame.
          const retire = place ? smoothstep(0, 14, drift) : 0;
          if (place) {
            const a = lerp(along[0], along[1], u) + 14 * Math.sin(drift * 0.07) - 13 * retire;
            const l = lerp(lat[0], lat[1], u) + 3 * Math.sin(drift * 0.053) + 9 * retire;
            const h = lerp(up[0], up[1], u) + 1.1 * Math.sin(drift * 0.041) + 6.5 * retire;
            consist.pointAlong(ctx.sFront, back - a, side * l, h, out.position);
            consist.pointAlong(ctx.sFront, 6.3, 0, 2.2, out.target);
          } else {
            // Flown in the engine's own frame, so the angle holds however the line bends.
            const wave = 3.5 * Math.sin(t * 0.19 + seed) * smoothstep(0, 3, t);
            const off = (clamp(lerp(swing[0], swing[1], u) + wave, 31, 45) * Math.PI) / 180;
            const dist = lerp(reach[0], reach[1], u) + 5 * Math.sin(drift * 0.057);
            track.frameAt(ctx.sFront - CHASE_ANCHOR, f);
            const flat = Math.hypot(f.tx, f.tz) || 1;
            const ahead = dist * Math.sin(off), abeam = side * dist * Math.cos(off);
            out.target.set(f.x, f.y + 2.6, f.z);
            out.position.set(
              f.x + (f.tx / flat) * ahead + f.sx * abeam,
              f.y + 2.6 + dist * rise + 1.4 * Math.sin(drift * 0.043),
              f.z + (f.tz / flat) * ahead + f.sz * abeam,
            );
          }
          const sway = place ? 0.4 : 1;
          out.position.x += 0.28 * sway * noise.noise1(t * 0.31, seed);
          out.position.y += 0.2 * sway * noise.noise1(t * 0.27, seed + 1);

          // Stay above ground and canopy, and rise until the train is actually visible.
          const floor = terrain.height(out.position.x, out.position.z, false) + clear + canopyAt(out.position.z);
          let need = Math.max(0, floor - out.position.y);
          if (crop > 0 && retire < 1) {
            // Where the ground rises toward the line, standing wheat would swallow the wheels: look over it.
            // Only ever a small lift, and only while the composed move lasts (later the engine may be deep
            // in a tunnel, where this line of sight runs through a whole hill).
            consist.pointAlong(ctx.sFront, 8, 0, 0.35, p);
            let over = 0;
            for (let i = 3; i <= 14; i++) {
              const s = i / 18;
              const top = terrain.height(lerp(out.position.x, p.x, s), lerp(out.position.z, p.z, s), false) + crop;
              over = Math.max(over, (top - p.y * s) / (1 - s) - out.position.y);
            }
            need = Math.max(need, Math.min(over, 2.5) * (1 - retire));
          }
          p.copy(out.position); p.y += need;
          for (let i = 0; i < 7 && !lineClear(p, out.target, sight, 18); i++) { p.y += 5; need += 5; }
          lift = lift === null ? need : lift + (need - lift) * (1 - Math.exp(-dt * (need > lift ? 2.4 : 0.7)));
          out.position.y += lift;

          // Turn the lens so the engine lands on its mark.
          const tanV = Math.tan((fov * Math.PI) / 360), tanH = tanV * (16 / 9);
          const ex = place ? lerp(place[0], place[2], u) : side < 0 ? markX : 1 - markX;
          aim.subVectors(out.target, out.position);
          const yaw = Math.atan2(aim.x, aim.z) + Math.atan((ex * 2 - 1) * tanH);   // +yaw turns the lens left
          const level = Math.atan2(aim.y, Math.hypot(aim.x, aim.z));
          let pitch;
          if (place) {
            // The composed take holds the horizon where it was asked for; as it retires it holds the
            // engine instead, however high the ground or the trees have made it climb.
            const hz = lerp(place[1], place[3], u);
            pitch = lerp(Math.atan((hz * 2 - 1) * tanV), level + Math.atan((2 * 0.63 - 1) * tanV), retire);
          } else {
            pitch = level + Math.atan((2 * markY - 1) * tanV);
          }
          out.target.set(Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), Math.cos(yaw) * Math.cos(pitch))
            .multiplyScalar(40).add(out.position);
          out.fov = fov;
          out.near = 0.6;
        },
      };
    },
  };

  // ---------------------------------------------------------------- beside the rails
  function tracksideSpot(s) {
    const z = track.zOfS(s);
    for (let dz = -26; dz <= 26; dz += 13) {
      const st = terrain.lineStateAt(z + dz);
      if (st.tunnel || st.bridge) return null;
    }
    // A post right under the lens would loom over the whole frame.
    if (Math.abs(s - Math.round(s / MILE_QUARTER) * MILE_QUARTER) < 7) return null;
    track.frameAt(s, f);
    const options = [];
    for (const side of [-1, 1]) {
      const x = f.x + f.sx * side * 4.3, zz = f.z + f.sz * side * 4.3;
      const ground = terrain.height(x, zz);
      const level = terrain.waterLevelAt(x, zz);
      if (ground > f.y + 0.15 || ground < f.y - 2.6 || (level !== null && ground < level + 0.2)) continue;
      // Not inside a station platform, and not standing on the level crossing.
      const station = terrain.townInfluence(x, zz)?.plan.station;
      if (station) {
        if (Math.sign(x - track.X(zz)) === station.side && Math.abs(zz - station.zc) < station.platformLen / 2 + 8) continue;
        if (Math.abs(zz - station.crossingZ) < 6) continue;
      }
      // The approach has to be visible too.
      const from = new THREE.Vector3(x, Math.max(ground + 0.7, f.y - 0.1), zz);
      const to = consist.pointAlong(s - 45, 0, 0, 2.4);
      if (!lineClear(from, to, 0.5, 20)) continue;
      options.push({ side, ground, town: terrain.townInfluence(x, zz) ? 1 : 0 });
    }
    return options.length ? options : null;
  }

  // The camera sets up a little way beyond a telegraph pole, so that one stands near in the frame, clear
  // of the engine, with its insulators and the wires swinging away from it. Poles stand every POLE_SPACING
  // metres (structures/lineside.js uses the same spacing and jitter).
  const POLE_AHEAD = 17;
  function besidePole(s) {
    const z = track.zOfS(s);
    const nearest = Math.round((z - POLE_AHEAD) / POLE_SPACING);
    for (const k of [nearest, nearest + 1, nearest - 1]) {
      const spot = track.sOfZ(k * POLE_SPACING + (hashFloat(k, 301) - 0.5) * 4 + POLE_AHEAD);
      // never so much closer than asked that the engine is upon the camera as soon as the shot opens
      if (spot - s > -30 && spot - s < POLE_SPACING && tracksideSpot(spot)) return spot;
    }
    return s;
  }

  const trackside = {
    id: 'trackside', label: 'Beside the rails', minTime: 7.2, maxTime: 9,
    lead: (speed) => Math.max(9, speed) * 3.0 + 8,
    /** Where the camera will stand for a train whose front is at sFront now. */
    spotFor: (sFront, speed) => besidePole(sFront + trackside.lead(speed)),
    fits: (c) => c.speed > 3 && !!tracksideSpot(c.sFront + trackside.lead(c.speed)),
    place(c) {
      for (let s = c.sFront + 300; s < c.sFront + 6000; s += 45) if (trackside.fits({ sFront: s, speed: c.speed })) return s;
      return null;
    },
    create(c, rng) {
      let spot = trackside.spotFor(c.sFront, c.speed);
      let choice, height, lateral;
      const seed = rng.range(0, 100);
      const target = new THREE.Vector3();
      const aim = new THREE.Vector3();
      let primed = false;
      function arm(s) {
        spot = s;
        const options = tracksideSpot(s) || [{ side: -1, ground: track.Y(track.zOfS(s)) - 0.8 }];
        choice = options.find((o) => o.side === -1 && rng.chance(0.72)) || rng.pick(options);
        track.frameAt(s, f);
        height = Math.max(choice.ground - f.y + 0.55, -0.22) + rng.range(0, 0.55);
        lateral = rng.range(3.7, 4.5);
        primed = false;
      }
      arm(spot);
      return {
        look: { yaw: Math.PI, pitch: 0.7 },
        /** Manual mode: once the train is well past, set up again further down the line. */
        rearm(ctx) {
          if (ctx.sFront - consist.length > spot + 55) {
            const s = trackside.spotFor(ctx.sFront, ctx.speed);
            if (tracksideSpot(s)) { arm(s); return true; }
          }
          return false;
        },
        update(ctx, dt, t, out) {
          consist.pointAlong(spot, 0, choice.side * lateral, height, out.position);
          const gap = spot - ctx.sFront;                  // metres until the engine draws level
          const w = smoothstep(17, -9, gap);
          consist.pointAlong(ctx.sFront, 1.2, 0, 2.35, aim);
          const back = clamp(ctx.sFront - spot + 8.5, 2, consist.length - 1.5);
          consist.pointAlong(ctx.sFront, back, 0, 2.15, p);
          aim.lerp(p, w);
          if (!primed) { target.copy(aim); primed = true; }
          target.lerp(aim, 1 - Math.exp(-dt * 9));
          out.target.copy(target);

          // The ground shakes as the engine arrives and keeps drumming while the coaches pass.
          const abreast = smoothstep(26, 4, gap) * smoothstep(consist.length + 22, consist.length - 6, -gap);
          const amp = abreast * Math.min(1, ctx.speed / 18) * (0.55 + 0.45 * smoothstep(14, 0, Math.abs(gap)));
          out.position.x += 0.013 * amp * noise.noise1(t * 23, seed);
          out.position.y += 0.017 * amp * noise.noise1(t * 27, seed + 1);
          out.target.x += 0.045 * amp * noise.noise1(t * 19, seed + 2);
          out.target.y += 0.05 * amp * noise.noise1(t * 21, seed + 3);
          out.roll = 0.006 * amp * noise.noise1(t * 17, seed + 4);
          out.fov = lerp(37, 55, w);
          out.near = 0.15;
        },
      };
    },
  };

  // ---------------------------------------------------------------- the viaduct, seen small in a big valley
  function viaductNear(s) {
    const z = track.zOfS(s);
    for (const seg of layout.inRange(z - 700, z + 700)) {
      if (seg.type !== 'viaduct') continue;
      const [a, b] = terrain.bridgeSpan(seg);
      const s0 = track.sOfZ(a), s1 = track.sOfZ(b);
      if (s > s0 + 45 && s < s1 + 35) return { seg, s0, s1, a, b };
    }
    return null;
  }

  const bridge = {
    id: 'bridge', label: 'Viaduct', minTime: 7.5, maxTime: 10,
    needsSite: true,   // a view of a viaduct: it can only be had by taking the train to one
    fits: (c) => !!viaductNear(c.sFront),
    entry: (s0) => s0 + 120,
    place(c) {
      const z = track.zOfS(c.sFront);
      const seg = nextSegment('viaduct', z, (q) => track.sOfZ(terrain.bridgeSpan(q)[0]) + 120 > c.sFront + 60);
      return seg ? bridge.entry(track.sOfZ(terrain.bridgeSpan(seg)[0])) : null;
    },
    /** Arc position at which a natural cut to this shot should happen, if one is coming up. */
    naturalStart(c) {
      const z = track.zOfS(c.sFront);
      for (const seg of layout.inRange(z, z + 900)) {
        if (seg.type !== 'viaduct') continue;
        const s = bridge.entry(track.sOfZ(terrain.bridgeSpan(seg)[0]));
        if (s > c.sFront) return s;
      }
      return null;
    },
    create(c, rng) {
      const hit = viaductNear(c.sFront) || viaductNear(bridge.entry(track.sOfZ(terrain.bridgeSpan(layout.nextOfType('viaduct', track.zOfS(c.sFront)))[0])));
      const v = terrain.features(hit.seg);
      const [a, b] = [hit.a, hit.b];
      const mid = (a + b) / 2;
      const deck = [0.12, 0.32, 0.5, 0.68, 0.88].map((t) => {
        const z = lerp(a, b, t);
        return new THREE.Vector3(track.X(z), track.Y(z) - 3, z);
      });
      // Scout the valley for a viewpoint that sees the whole span, and from which the train on the deck
      // stands clear against the sky and the haze rather than against a dark wooded hillside.
      const rise = new THREE.Vector3();
      const openBehind = (from, d) => {
        rise.subVectors(d, from);
        rise.y += 6;                       // the coaches, a little above the parapet
        const run = Math.hypot(rise.x, rise.z);
        for (let t = 120; t < 2000; t += 130) {
          const k = 1 + t / run;
          if (terrain.natural(from.x + rise.x * k, from.z + rise.z * k, false) > from.y + rise.y * k - 4) return false;
        }
        return true;
      };
      let best = null;
      for (const side of [-1, 1]) {
        for (const dz of [-190, -125, -70, 70, 125, 190]) {
          for (const lat of [255, 320, 395]) {
            const x = track.X(mid) + side * lat, z = mid + dz;
            const ground = terrain.height(x, z, false);
            const y = Math.max(v.floorY + 24 + 18 * rng.next(), ground + 9);
            const pos = new THREE.Vector3(x, y, z);
            let seen = 0, open = 0;
            for (const d of deck) {
              if (!lineClear(pos, d, 4, 30)) continue;
              seen++;
              if (openBehind(pos, d)) open++;
            }
            const score = seen * 3 + open * 1.1 - Math.max(0, y - v.deckY - 8) * 0.08 + (side === -1 ? 1.4 : 0.4) + rng.next() * 1.6 - Math.abs(lat - 320) * 0.004;
            if (!best || score > best.score) best = { score, pos, side };
          }
        }
      }
      const target = new THREE.Vector3(track.X(mid), v.floorY + v.depth * 0.68, mid);
      const dist = best.pos.distanceTo(target);
      const hfov = 2 * Math.atan(((b - a) * 0.68) / dist);
      const fov = clamp((2 * Math.atan(Math.tan(hfov / 2) / (16 / 9)) * 180) / Math.PI, 25, 44);
      const toTarget = target.clone().sub(best.pos).normalize();
      const right = new THREE.Vector3().crossVectors(toTarget, new THREE.Vector3(0, 1, 0)).normalize();
      const drift = rng.sign();
      return {
        look: { yaw: Math.PI, pitch: 0.7 },
        span: hit,
        update(ctx, dt, t, out) {
          const u = smootherstep(0, 1, t / 13);
          out.position.copy(best.pos).addScaledVector(toTarget, 26 * u).addScaledVector(right, drift * 16 * u);
          out.position.y += 2.5 * u;
          out.target.copy(target);
          out.fov = fov - 2.5 * u;
          out.near = 1.5;
        },
      };
    },
  };

  // ---------------------------------------------------------------- window seat
  const interior = {
    id: 'interior', label: 'Window seat', minTime: 6.5, maxTime: 9.5,
    fits: (c) => !inTunnelBetween(c.sFront - 110, c.sFront + c.speed * 8 - 20),
    place(c) {
      for (let s = c.sFront + 260; s < c.sFront + 6000; s += 70) if (interior.fits({ sFront: s, speed: c.speed })) return s;
      return null;
    },
    create(c, rng, opts = {}) {
      // The sun is low ahead on the +x side and its light travels back down the car, so both views look
      // back along the train: that way the lit faces of the seats and the window are in frame together.
      const side = opts.side ?? 1;
      const variant = opts.variant ?? (rng.chance(0.6) ? 0 : 1);
      const zk = COACH.windowCentres[opts.bay ?? rng.int(2, 4)];
      const eye = new THREE.Vector3(), aim = new THREE.Vector3();
      const q = new THREE.Quaternion();
      // Standing at a platform the seat looks out of the window onto the station: the near seat is taken on
      // the platform side, and the platform, its lamps and the building beyond fill the frame.
      let station = platformAt(c.sFront, c.speed);
      let outward = station ? platformSide(CAMERA_COACH, side * 0.6, COACH.floorY + 1.25, zk + 0.9, station) : side;
      let watch = station ? 1 : 0;
      return {
        look: { yaw: 2.3, pitch: 0.75 },
        interior: true,
        update(ctx, dt, t, out) {
          const u = smootherstep(0, 1, t / 11);
          const breathe = Math.sin(t * 0.55) * 0.012;
          const platform = platformAt(ctx.sFront, ctx.speed);
          if (platform) {
            station = platform;
            outward = platformSide(CAMERA_COACH, side * 0.6, COACH.floorY + 1.25, zk + 0.9, platform);
          }
          const turn = 1 - Math.exp(-dt / 0.6);
          watch += ((platform ? 1 : 0) - watch) * turn;
          if (variant === 0) {
            // In the window seat: over the table to the sunlit chair facing, the country sliding by beside it.
            eye.set(side * (0.6 - 0.03 * u), COACH.floorY + 1.25 + breathe, zk + 0.9 - 0.12 * u);
            aim.set(side * (1.08 - 0.03 * u), 2.14 + breathe, zk - 0.98 + 0.16 * u);
          } else {
            // Across the aisle: one table, its lamp and the sunlit armchair against the window. The lens sits
            // at a seated eye and looks nearly level, so the country and its sky fill the upper frame.
            eye.set(-side * (0.4 - 0.08 * u), COACH.floorY + 1.31 + breathe, zk + 0.8 - 0.12 * u);
            aim.set(side * 1.0, 2.295 + breathe * 0.5, zk - 0.62 + 0.12 * u);
          }
          if (watch > 0.001 && station) {
            // This carriage stands at the rear end of the platform, so the station is ahead of the seat:
            // lean to the back of the bay and look out and forward along the platform, through the glass.
            eye.lerp(probeA.set(outward * 0.62, COACH.floorY + 1.27 + breathe, zk - 0.85), watch);
            aim.lerp(probeB.set(outward * 5.7, 2.2 + breathe, zk + 8), watch);
          }
          consist.localToWorld(CAMERA_COACH, eye.x, eye.y, eye.z, out.position);
          consist.localToWorld(CAMERA_COACH, aim.x, aim.y, aim.z, out.target);
          q.copy(consist.vehicles[CAMERA_COACH].quaternion);
          out.up.set(0, 1, 0).applyQuaternion(q);
          out.fov = variant === 0 ? 60 : 52;
          out.near = 0.04;
        },
      };
    },
  };

  // ---------------------------------------------------------------- out of the dark into the sun
  function tunnelExitNear(s) {
    const z = track.zOfS(s);
    for (const seg of layout.inRange(z - 500, z + 500)) {
      if (seg.type !== 'tunnel') continue;
      const [a, b] = terrain.tunnelSpan(seg);
      const s0 = track.sOfZ(a), s1 = track.sOfZ(b);
      if (s > s0 + 20 && s < s1) return { seg, s0, s1 };
    }
    return null;
  }
  // The shot opens with the engine still this far back in the dark: about two seconds to the mouth.
  const exitLead = (speed) => clamp(speed, 10, 30) * 2.0;

  // The exit shot, keyed to `past`, the metres the engine's front has gone beyond the way out (negative while
  // it is still inside). Keying on distance, not time, makes it hold at any speed. The camera stands low in the
  // cutting on the sun side, so the low sun comes from over its shoulder, and looks back at the portal: first
  // the black mouth and the headlamp coming; then the engine breaks out of it into the sun, its smokebox and
  // flank turning to gold against the dark, while the camera backs away just ahead of it and swings wide.
  //   [past, camera metres beyond the portal, camera lateral (+ = sun side), camera height above rail,
  //    aim metres beyond the portal, aim lateral, aim height, lens]
  const EXIT = [
    [-100, 45.5, 2.6, 2.05, 0, -0.1, 3.5, 23.5],
    [-40, 43.5, 2.65, 1.95, 0, -0.1, 3.45, 23.5],
    [-12, 41.0, 2.85, 1.8, 0, -0.05, 3.4, 23],
    [4, 40.0, 3.2, 1.7, 2.5, 0.1, 3.3, 23],
    [18, 41.5, 3.9, 1.8, 10, 0.15, 3.2, 25],
    [30, 47.0, 4.5, 2.05, 21.5, 0.2, 3.1, 26.5],
    [46, 60.0, 5.3, 2.25, 37.5, 0.3, 3.05, 29],
    [66, 78.0, 6.8, 2.5, 58, 0.35, 3.0, 32],
    [96, 106.5, 9.2, 2.85, 89, 0.2, 2.95, 35],
    [140, 149.5, 11.5, 3.3, 134, 0, 2.95, 38],
    // (held level and at the engine's own pace into the end, so the run-on past it joins without a bump)
    [190, 199.5, 11.5, 3.3, 184, 0, 2.95, 38],
  ];
  // The eye as the engine comes out: [past, exposure, glare]. Adapted to the dark of the mouth, then dazzled
  // as the sunlit engine and its steam burst out into view, then settling as the eye closes down.
  const EYE = [
    [-100, 1.2, 0.0], [-14, 1.24, 0.05], [6, 1.65, 0.35], [22, 2.85, 1.0], [36, 2.5, 0.92],
    [56, 1.76, 0.55], [84, 1.36, 0.35], [150, 1.1, 0.2],
  ];
  /** Catmull-Rom through uneven keys, so the camera never jerks as it passes one. Writes columns 1.. to out. */
  function keyed(keys, x, out) {
    const last = keys.length - 1;
    const t = clamp(x, keys[0][0], keys[last][0]);
    let i = 0;
    while (i < last - 1 && t > keys[i + 1][0]) i++;
    const p1 = keys[i], p2 = keys[i + 1], p0 = keys[Math.max(0, i - 1)], p3 = keys[Math.min(last, i + 2)];
    const span = p2[0] - p1[0], u = (t - p1[0]) / span, u2 = u * u, u3 = u2 * u;
    for (let c = 1; c < p1.length; c++) {
      const m1 = i > 0 ? ((p2[c] - p0[c]) / (p2[0] - p0[0])) * span : 0;
      const m2 = i < last - 1 ? ((p3[c] - p1[c]) / (p3[0] - p1[0])) * span : p2[c] - p1[c];
      out[c - 1] = (2 * u3 - 3 * u2 + 1) * p1[c] + (u3 - 2 * u2 + u) * m1 + (-2 * u3 + 3 * u2) * p2[c] + (u3 - u2) * m2;
    }
    return out;
  }
  const pose = new Array(7).fill(0);
  const eyeOut = [1, 0];

  /** The bores around arc position s, [in, out], in order. Refreshed only after real travel: nothing per frame. */
  function createBores() {
    const spans = [];
    let centre = -1e9;
    return (s) => {
      if (Math.abs(s - centre) > 300) {
        centre = s;
        spans.length = 0;
        const z = track.zOfS(s);
        for (const seg of layout.inRange(z - 900, z + 900)) {
          if (seg.type !== 'tunnel') continue;
          const [a, b] = terrain.tunnelSpan(seg);
          spans.push([track.sOfZ(a), track.sOfZ(b)]);
        }
        spans.sort((p, q) => p[0] - q[0]);
      }
      return spans;
    };
  }

  const tunnel = {
    id: 'tunnel', label: 'Out of the tunnel', minTime: 8.2, maxTime: 9.6,
    needsSite: true,   // a view of a tunnel mouth: it can only be had by taking the train to one
    fits(c) {
      const hit = tunnelExitNear(c.sFront);
      if (!hit || c.speed < 3) return false;
      const gap = hit.s1 - c.sFront;
      return gap > exitLead(c.speed) * 0.7 && gap < exitLead(c.speed) * 1.25;
    },
    place(c) {
      const z = track.zOfS(c.sFront);
      const seg = nextSegment('tunnel', z - 200, (q) => track.sOfZ(terrain.tunnelSpan(q)[1]) - exitLead(c.speed) > c.sFront + 60);
      return seg ? track.sOfZ(terrain.tunnelSpan(seg)[1]) - exitLead(c.speed) : null;
    },
    naturalStart(c) {
      const z = track.zOfS(c.sFront);
      for (const seg of layout.inRange(z - 100, z + 900)) {
        if (seg.type !== 'tunnel') continue;
        const s = track.sOfZ(terrain.tunnelSpan(seg)[1]) - exitLead(c.speed);
        if (s > c.sFront) return s;
      }
      return null;
    },
    create(c, rng) {
      const speed = Math.max(8, c.speed);
      const hit = tunnelExitNear(c.sFront) || tunnelExitNear(tunnel.place(c) ?? c.sFront);
      let exitS = hit ? hit.s1 : c.sFront + exitLead(speed);
      const bores = createBores();
      const seed = rng.range(0, 100);
      // The telegraph poles stand on the camera's side here: none from the mouth to well past the take, and past
      // where a take left running (manual mode) crosses back over their line. (A new array for each way out:
      // the lineside notices a change by identity.)
      let clearPoles = null, cleared = null;
      const clearAt = (s) => {
        cleared = s;
        clearPoles = [track.zOfS(s) - 8, track.zOfS(s + 440)];
      };
      clearAt(exitS);
      return {
        look: { yaw: Math.PI, pitch: 0.6 },
        get clearPoles() { return clearPoles; },
        get exitS() { return exitS; },
        /** The eye for this move (main.js): an exposure multiplier, and 0..1 of extra glare off bright things. */
        exposure: 1,
        glare: 0,
        update(ctx, dt, t, out) {
          // Manual mode only: once this way out is long past and the engine nears the next tunnel, the take
          // starts again outside that tunnel's way out (a plain cut; no camera could follow it through the hill).
          for (const [a, b] of bores(ctx.sFront)) {
            if (b > exitS + 1 && ctx.sFront > a - 30 && ctx.sFront < b - 30) { exitS = b; break; }
          }
          if (exitS !== cleared) clearAt(exitS);
          const past = ctx.sFront - exitS;
          keyed(EXIT, past, pose);
          let ahead = pose[0], side = pose[1], high = pose[2], aimAhead = pose[3];
          const aimSide = pose[4], aimHigh = pose[5], lens = pose[6];
          // Waiting long for the engine (manual mode), it creeps in toward the mouth rather than standing dead.
          ahead += clamp(EXIT[0][0] - past, 0, 260) * 0.03;
          // Past the last key (manual mode) the camera runs on beside the engine, then draws in to ride just
          // inside the lineside, high enough to clear parapets, platforms and fences.
          const run = Math.max(0, past - EXIT[EXIT.length - 1][0]);
          if (run > 0) {
            const settle = smootherstep(30, 260, run);
            ahead += run;
            aimAhead += run;
            side = lerp(side, -5.2, settle);
            high = lerp(high, 4.6, settle);
          }
          consist.pointAlong(exitS + ahead, 0, side, high, out.position);
          consist.pointAlong(exitS + aimAhead, 0, aimSide, aimHigh, out.target);

          // a camera held low beside the line: it breathes, and shudders as the engine bears down on it
          const near = smoothstep(34, 9, ahead - past) * smoothstep(-6, 14, past) * Math.min(1, ctx.speed / 18);
          out.position.x += 0.01 * (0.35 + near) * noise.noise1(t * 6.1, seed) + 0.009 * near * noise.noise1(t * 17, seed + 4);
          out.position.y += 0.012 * (0.35 + near) * noise.noise1(t * 7.7, seed + 1) + 0.01 * near * noise.noise1(t * 19, seed + 5);
          out.target.y += 0.025 * (0.3 + near) * noise.noise1(t * 5.3, seed + 2) + 0.026 * near * noise.noise1(t * 15, seed + 6);
          out.roll = 0.0022 * (0.3 + near) * noise.noise1(t * 4.1, seed + 3);

          // never under the turf
          if (!terrain.lineStateAt(out.position.z).tunnel) {
            const floor = terrain.height(out.position.x, out.position.z, false) + 0.7;
            const over = out.position.y - floor;           // a soft floor: eased into, never struck
            if (over < 1.5) out.position.y = floor + Math.log1p(Math.exp(over * 6)) / 6;
          }
          keyed(EYE, past, eyeOut);
          this.exposure = eyeOut[0];
          this.glare = Math.max(0, eyeOut[1]);
          out.fov = lens;
          out.near = 0.3;
        },
      };
    },
  };

  // ---------------------------------------------------------------- the driver's view (C)
  // The cab's front windows are two small dark ports, so the road is watched as drivers watched it: from the
  // left side of the cab, head out past the side sheet, looking along the boiler. Locomotive frame: +x is the
  // left, y is above the rail head, +z is forward. The eye is a standing man's height over the footplate, far
  // enough out (0.4 m) to see past the cab front, well inside the nearest platform edge (2.35 m).
  const CAB_EYE = [1.74, 3.18, -4.92];
  const CAB_AIM = [0.9, 2.05, 6.0];
  // metres from the front buffer to the driving axle under the cab: the one whose rail joints are felt
  const CAB_AXLE = VEHICLE_SPECS.loco.length / 2 + 3.15;
  const cab = {
    id: 'cab', label: "Driver's cab", minTime: 8, maxTime: 10,
    fits: () => true,
    place: (c) => c.sFront,
    create(c, rng) {
      const seed = rng.range(0, 100);
      // Waiting at a platform the driver stands on the platform side of the footplate and looks along the
      // platform, so the station itself is in view while the engine stands there; under way, head out of
      // his own side and eyes on the road, as ever.
      let station = platformAt(c.sFront, c.speed);
      let seat = station ? platformSide(0, CAB_EYE[0], CAB_EYE[1], CAB_EYE[2], station) * CAB_EYE[0] : CAB_EYE[0];
      let watch = station ? 1 : 0;
      const platform = new THREE.Vector3();
      return {
        look: { yaw: 2.4, pitch: 0.7 },
        update(ctx, dt, t, out) {
          const pace = Math.min(1, ctx.speed / 18);
          // The head finds the platform side as the engine draws up, and turns to the station once it stands.
          const at = platformAt(ctx.sFront, ctx.speed);
          if (at) station = at;
          const turn = 1 - Math.exp(-dt / 0.6);
          seat += ((at ? platformSide(0, CAB_EYE[0], CAB_EYE[1], CAB_EYE[2], at) * CAB_EYE[0] : CAB_EYE[0]) - seat) * turn;
          watch += ((at ? 1 : 0) - watch) * turn;
          // a knock from each joint, in step with the clack: the same arc positions the sound uses
          const past = (((ctx.sFront - CAB_AXLE) % RAIL_JOINT) + RAIL_JOINT) % RAIL_JOINT;
          const since = past / Math.max(3, ctx.speed);
          const knock = pace * Math.exp(-since / 0.13) * Math.sin(since * Math.PI * 12);
          // the slow roll of the engine on its springs, and a fine tremor over it
          const x = pace * (0.014 * noise.noise1(t * 0.85, seed) + 0.0025 * noise.noise1(t * 7.1, seed + 1));
          const y = pace * (0.008 * noise.noise1(t * 1.35, seed + 2) + 0.0025 * noise.noise1(t * 10.7, seed + 3)) + 0.007 * knock
            + 0.0015 * Math.sin(t * 1.7);
          consist.localToWorld(0, seat + x, CAB_EYE[1] + y, CAB_EYE[2], out.position);
          // the head steadies itself: the aim follows only part of what the body does
          consist.localToWorld(0, CAB_AIM[0] + x * 0.4, CAB_AIM[1] + y * 0.4, CAB_AIM[2], out.target);
          if (watch > 0.001 && station) {
            // along the platform just ahead of the engine, on the station's side
            consist.pointAlong(ctx.sFront, 4, station.side * 7.2, 2.9, platform);
            out.target.lerp(platform, watch);
          }
          out.up.set(0, 1, 0).applyQuaternion(consist.vehicles[0].quaternion);
          out.roll = pace * (0.0045 * noise.noise1(t * 0.7, seed + 4)) + 0.0012 * knock;
          out.fov = 58;
          out.near = 0.06;
        },
      };
    },
  };

  // ---------------------------------------------------------------- free inspection (tools only, no key)
  const inspect = {
    id: 'inspect', label: 'Inspect', minTime: 1e9, maxTime: 1e9,
    fits: () => true,
    place: (c) => c.sFront,
    create(c, rng, opts = {}) {
      const eye = opts.eye ?? [20, -14, 6];
      const look = opts.target ?? [8, 0, 2.5];
      const q = new THREE.Quaternion();
      return {
        look: { yaw: Math.PI, pitch: 1.4 },
        interior: !!opts.interior,
        update(ctx, dt, t, out) {
          if (opts.space === 'world') {
            out.position.fromArray(eye);
            out.target.fromArray(look);
          } else if (opts.space === 'vehicle') {
            const index = opts.vehicle ?? CAMERA_COACH;
            consist.localToWorld(index, eye[0], eye[1], eye[2], out.position);
            consist.localToWorld(index, look[0], look[1], look[2], out.target);
            q.copy(consist.vehicles[index].quaternion);
            out.up.set(0, 1, 0).applyQuaternion(q);
          } else {
            // 'train' space: [metres behind the front buffer, sideways (+ is the sun side), height above rail]
            consist.pointAlong(ctx.sFront, eye[0], eye[1], eye[2], out.position);
            consist.pointAlong(ctx.sFront, look[0], look[1], look[2], out.target);
          }
          out.fov = opts.fov ?? 40;
          out.near = opts.near ?? 0.1;
        },
      };
    },
  };

  /**
   * How dark a viewer's surroundings are, for the eye: unlike the light reaching the camera it stays at 1
   * right up to the mouth ahead, so the daylight beyond burns out until the camera is itself out in it.
   * Written by insideTunnel().
   */
  const eye = { dark: 0 };

  /** Is a camera at this true position inside a tunnel bore? */
  function insideTunnel(position) {
    eye.dark = 0;
    const state = terrain.lineStateAt(position.z);
    if (!state.tunnel) return 0;
    const dx = Math.abs(position.x - track.X(position.z));
    const dy = position.y - track.Y(position.z);
    if (dx > 6.2 || dy > TUNNEL_CROWN + 0.5) return 0;
    const [a, b] = state.span;
    eye.dark = Math.min(smoothstep(0, 24, position.z - a), smoothstep(-0.6, 1.8, b - position.z));
    return smoothstep(0, 34, Math.min(position.z - a, b - position.z));
  }

  return { list: { drone, trackside, bridge, interior, tunnel, cab, inspect }, insideTunnel, eye, lineClear };
}
