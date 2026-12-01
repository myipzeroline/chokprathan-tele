import { EventEmitter } from 'node:events';

/**
 * In-process "something new was committed" signal.
 * It carries no data on purpose: waiters re-read MariaDB, so the DB stays the single source of truth
 * and a missed ring can only delay a reader, never make it skip or duplicate a row.
 */
export class Doorbell {
  #ee = new EventEmitter();
  #closed = false;

  constructor() {
    this.#ee.setMaxListeners(0);
  }

  /** ring() wakes waiters without a key; ring(key) wakes only the waiters of that key (e.g. one order). */
  ring(key) {
    this.#ee.emit(key ? `k:${key}` : 'ring');
  }

  /** Calls fn on every ring; returns an unsubscribe function. */
  subscribe(fn) {
    this.#ee.on('ring', fn);
    return () => this.#ee.off('ring', fn);
  }

  /**
   * Registers immediately (call it BEFORE querying the DB to avoid a lost-wakeup race), await later.
   * `promise` resolves true when rung, false on timeout / cancel / close.
   */
  wait(ms, key) {
    if (this.#closed || ms <= 0) return { promise: Promise.resolve(false), cancel() {} };
    const event = key ? `k:${key}` : 'ring';
    let finish;
    const promise = new Promise((resolve) => {
      const onRing = () => finish(true);
      const onClose = () => finish(false);
      const timer = setTimeout(onClose, ms);
      finish = (value) => {
        clearTimeout(timer);
        this.#ee.off(event, onRing);
        this.#ee.off('close', onClose);
        resolve(value);
      };
      this.#ee.on(event, onRing);
      this.#ee.on('close', onClose);
    });
    return { promise, cancel: () => finish(false) };
  }

  close() {
    this.#closed = true;
    this.#ee.emit('close');
  }
}
