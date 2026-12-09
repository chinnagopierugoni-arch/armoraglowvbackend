import { mkdir, rename, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { dirname } from 'node:path';

/**
 * Synchronously reads and parses a JSON file, returning null if missing or unreadable.
 */
export function readJsonSync(filePath) {
  if (!filePath) return null;
  try {
    const raw = readFileSync(filePath, 'utf8');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/**
 * Coalesced atomic JSON writer so concurrent updates never interleave or corrupt disk state.
 */
export class AtomicJsonWriter {
  constructor(filePath) {
    this.filePath = filePath || null;
    this.dirty = false;
    this.writing = false;
    this.counter = 0;
    this.pendingPromise = null;
  }

  schedule(snapshotProvider) {
    if (!this.filePath) return Promise.resolve();
    this.dirty = true;
    this.snapshotProvider = snapshotProvider;
    if (this.pendingPromise) return this.pendingPromise;
    this.pendingPromise = this._drain();
    return this.pendingPromise;
  }

  async _drain() {
    this.writing = true;
    try {
      while (this.dirty) {
        this.dirty = false;
        const payload = this.snapshotProvider();
        await mkdir(dirname(this.filePath), { recursive: true });
        this.counter += 1;
        const tmpPath = `${this.filePath}.${process.pid}.${this.counter}.tmp`;
        await writeFile(tmpPath, JSON.stringify(payload), 'utf8');
        await rename(tmpPath, this.filePath);
      }
    } catch (error) {
      if (process.env.NODE_ENV !== 'test') {
        console.warn(`Persistence write warning (${this.filePath}):`, error?.message ?? error);
      }
    } finally {
      this.writing = false;
      this.pendingPromise = null;
    }
  }
}
