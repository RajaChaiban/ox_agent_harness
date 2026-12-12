// One lock per world folder, so jobs running at the same time never read-modify-write its files together.
import { resolve } from "node:path";

export class Lock {
  private tail: Promise<unknown> = Promise.resolve();

  /** Run `fn` after everything queued before it has finished, failed or not. */
  run<T>(fn: () => T | Promise<T>): Promise<T> {
    const result = this.tail.then(fn);
    this.tail = result.catch(() => {});
    return result;
  }
}

const locks = new Map<string, Lock>();

/** The lock of one world folder, shared by every job in this process. */
export function worldLock(worldDir: string): Lock {
  const key = resolve(worldDir).toLowerCase();
  let lock = locks.get(key);
  if (!lock) {
    lock = new Lock();
    locks.set(key, lock);
  }
  return lock;
}
