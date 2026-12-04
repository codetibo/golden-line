// The soundtrack of the ride, synthesised entirely with Web Audio: no files, no worklets, no module
// workers, so it runs from file://. A classic inline worker renders the samples while the ride loads;
// the AudioContext waits for a first gesture.
import BankWorker from './bank-worker.js?worker&inline';
import { buildBank, IMPULSE_RATE } from './bank.js';
import { createEngine } from './engine.js';

const GESTURE_MS = 120;

function requestBank() {
  return new Promise((resolve) => {
    let worker = null;
    let settled = false;
    const settle = (bank) => {
      settled = true;
      worker?.terminate();
      resolve(bank);
    };
    // If workers are blocked, render in small slices here instead.
    const fallback = () => {
      if (settled) return;
      settled = true;
      worker?.terminate();
      buildBank().then(resolve);
    };
    try {
      worker = new BankWorker();
      worker.onmessage = (event) => settle(event.data);
      worker.onerror = (event) => { event.preventDefault(); fallback(); };
      worker.postMessage('render');
    } catch {
      fallback();
    }
  });
}

export async function create(ctx) {
  const AudioContextClass = globalThis.AudioContext || globalThis.webkitAudioContext;

  let bank = null;
  let audio = null;
  let engine = null;
  let wiring = false;
  let muted = false;
  let unlockedAt = -Infinity;
  let unavailable = !AudioContextClass;
  let reported = false;
  let sleepTimer = 0;

  const level = () => (muted || document.hidden ? 0 : 1);

  function fail(error) {
    unavailable = true;
    console.warn('[audio] sound is not available:', error.message);
  }

  /**
   * The desk is wired once there are both a context (after a gesture) and a bank. It takes a few short
   * tasks rather than one long one, so the key press that unlocks the sound does not stall the picture.
   */
  function wire() {
    if (wiring || !audio || !bank || unavailable) return;
    wiring = true;
    setTimeout(() => {
      try {
        engine = createEngine(audio, { bank, world: ctx.world, consist: ctx.consist, deferImpulses: true });
        engine.setLevel(level(), 0.4);
        engine.graph.impulseJobs.forEach((job, i) => setTimeout(job, 90 * (i + 1)));
      } catch (error) {
        fail(error);
      }
    }, 30);
  }

  // Not awaited: the picture never waits for the sound.
  if (!unavailable) requestBank().then((result) => { bank = result; wire(); }).catch(fail);

  /** Called on every key press and click; only the first does the real work. */
  function start() {
    if (unavailable) return;
    if (!audio) {
      try {
        audio = new AudioContextClass({ latencyHint: 'interactive', sampleRate: IMPULSE_RATE });
      } catch {
        try {
          audio = new AudioContextClass();
        } catch (error) {
          fail(error);
          return;
        }
      }
      unlockedAt = performance.now();
      wire();
    }
    if (audio.state !== 'running' && !document.hidden) audio.resume().catch(() => {});
  }

  // A hidden tab freezes the picture, so the sound fades out and rests with it.
  document.addEventListener('visibilitychange', () => {
    if (!audio) return;
    clearTimeout(sleepTimer);
    if (document.hidden) {
      engine?.setLevel(0, 0.05);
      sleepTimer = setTimeout(() => audio.suspend().catch(() => {}), 350);
    } else {
      audio.resume().catch(() => {});
      engine?.jump();
      engine?.setLevel(level(), 0.25);
    }
  });

  return {
    start,
    update(frame) {
      // A browser may suspend the context under load or after a device change; try to bring it back instead of staying silent.
      if (audio && audio.state === 'suspended' && !document.hidden) audio.resume().catch(() => {});
      if (!engine || audio.state !== 'running') return;
      try {
        engine.update(frame);
      } catch (error) {
        // The picture must carry on whatever happens to the sound.
        if (!reported) console.error('[audio]', error);
        reported = true;
      }
    },
    onJump() { engine?.jump(); },
    onCut(id) { engine?.cut(id); },
    /** The departure call, ten seconds before a station stop is given up. */
    onDeparture() { engine?.whistle('station', 0.2); },
    toggleMute() {
      // If M was the very first key, the player is asking for sound, not for silence.
      if (!muted && performance.now() - unlockedAt < GESTURE_MS) {
        unlockedAt = -Infinity;
        return false;
      }
      muted = !muted;
      engine?.setLevel(level(), muted ? 0.035 : 0.12);
      return muted;
    },
    /** For capture and test tools. */
    debug: () => ({ audio, engine, bank, muted, unavailable }),
  };
}
