import { EventEmitter } from 'node:events';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { BoardEvent } from '../types.js';
import { BoardEventSchema } from '../types.js';

export class BoardBroadcastError extends Error {
  constructor(recipient: string) {
    super(`Broadcast to @all is not allowed: ${recipient}`);
    this.name = 'BoardBroadcastError';
  }
}

export interface WaitForEventOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  filter?: (event: BoardEvent) => boolean;
}

export class BoardEventBus {
  private readonly events = new EventEmitter();
  private readonly boardPath: string;
  private writeChain: Promise<unknown> = Promise.resolve();
  private hydrated = false;
  private lastSeq = 0;

  constructor(boardPath: string) {
    this.boardPath = boardPath;
    this.events.setMaxListeners(0);
  }

  private async hydrate(): Promise<void> {
    if (this.hydrated) return;
    const existing = await this.readSince(0);
    this.lastSeq = existing.reduce((maximum, event) => Math.max(maximum, event.seq), 0);
    this.hydrated = true;
  }

  async publish(input: Omit<BoardEvent, 'seq' | 'ts'> & { ts?: string }): Promise<BoardEvent> {
    const recipient = String(input.to).trim();
    if (recipient === '@all' || recipient.startsWith('@all')) {
      throw new BoardBroadcastError(recipient);
    }
    await this.hydrate();

    const operation = this.writeChain.then(async () => {
      const event = BoardEventSchema.parse({
        ...input,
        seq: this.lastSeq + 1,
        ts: input.ts ?? new Date().toISOString(),
      });
      await fs.mkdir(path.dirname(this.boardPath), { recursive: true });
      await fs.appendFile(this.boardPath, `${JSON.stringify(event)}\n`, 'utf8');
      this.lastSeq = event.seq;
      this.events.emit('event', event);
      return event;
    });

    this.writeChain = operation.catch(() => undefined);
    return operation;
  }

  async readSince(cursor: number, limit?: number): Promise<BoardEvent[]> {
    let content: string;
    try {
      content = await fs.readFile(this.boardPath, 'utf8');
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return [];
      throw error;
    }

    const events: BoardEvent[] = [];
    for (const line of content.split(/\r?\n/)) {
      if (line.trim().length === 0) continue;
      const event = BoardEventSchema.parse(JSON.parse(line));
      if (event.seq <= cursor) continue;
      events.push(event);
      if (limit !== undefined && events.length >= limit) break;
    }
    return events;
  }

  async readTail(limit = 20): Promise<BoardEvent[]> {
    const events = await this.readSince(0);
    return events.slice(-limit);
  }

  async waitForEvent(cursor: number, options?: WaitForEventOptions): Promise<BoardEvent[]> {
    return new Promise<BoardEvent[]>((resolve) => {
      let settled = false;
      let ready = false;
      const buffered: BoardEvent[] = [];
      let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
      let listener: ((event: BoardEvent) => void) | undefined;
      let abortListener: (() => void) | undefined;

      const cleanup = (): void => {
        if (timeoutTimer !== undefined) clearTimeout(timeoutTimer);
        if (listener !== undefined) this.events.off('event', listener);
        if (abortListener !== undefined) options?.signal?.removeEventListener('abort', abortListener);
      };

      const finish = (events: BoardEvent[]): void => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(events);
      };

      listener = (event: BoardEvent): void => {
        if (event.seq <= cursor) return;
        if (options?.filter && !options.filter(event)) return;
        if (!ready) {
          buffered.push(event);
          return;
        }
        finish([event]);
      };

      this.events.on('event', listener);

      if (options?.timeoutMs !== undefined) {
        timeoutTimer = setTimeout(() => finish([]), options.timeoutMs);
      }
      if (options?.signal) {
        if (options.signal.aborted) {
          finish([]);
          return;
        } else {
          abortListener = () => finish([]);
          options.signal.addEventListener('abort', abortListener, { once: true });
        }
      }

      this.readSince(cursor)
        .then((existing) => {
          if (settled) return;
          const matchedExisting = existing.filter((event) =>
            options?.filter ? options.filter(event) : true);
          const mergedBySeq = new Map<number, BoardEvent>();
          for (const event of matchedExisting) mergedBySeq.set(event.seq, event);
          for (const event of buffered) mergedBySeq.set(event.seq, event);
          const combined = [...mergedBySeq.values()].sort((left, right) => left.seq - right.seq);
          if (combined.length > 0) {
            finish(combined);
            return;
          }
          ready = true;
        })
        .catch(() => {
          if (!settled) ready = true;
        });
    });
  }
}
