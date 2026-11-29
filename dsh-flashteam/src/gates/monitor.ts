import type { BoardEventBus } from '../state/board.js';

export interface StallEvent {
  taskId: string;
  sessionId: string;
  silentMs: number;
}

export interface StallWatchdogOptions {
  stallTimeoutMs: number;
  board: BoardEventBus;
  onStall?: (event: StallEvent) => void | Promise<void>;
  now?: () => number;
}

interface TrackedWorker {
  sessionId: string;
  lastHeartbeatAt: number;
  timer: ReturnType<typeof setTimeout>;
}

export class StallWatchdog {
  private readonly tracked = new Map<string, TrackedWorker>();
  private readonly now: () => number;

  constructor(private readonly options: StallWatchdogOptions) {
    this.now = options.now ?? Date.now;
  }

  track(taskId: string, sessionId: string): void {
    this.clearTimer(taskId);
    this.tracked.set(taskId, {
      sessionId,
      lastHeartbeatAt: this.now(),
      timer: this.scheduleTimer(taskId),
    });
  }

  heartbeat(taskId: string): void {
    const tracked = this.tracked.get(taskId);
    if (tracked === undefined) return;
    this.clearTimer(taskId);
    const refreshed: TrackedWorker = {
      ...tracked,
      lastHeartbeatAt: this.now(),
      timer: this.scheduleTimer(taskId),
    };
    this.tracked.set(taskId, refreshed);
  }

  untrack(taskId: string): void {
    this.clearTimer(taskId);
    this.tracked.delete(taskId);
  }

  isTracking(taskId: string): boolean {
    return this.tracked.has(taskId);
  }

  stopAll(): void {
    for (const taskId of this.tracked.keys()) this.clearTimer(taskId);
    this.tracked.clear();
  }

  private scheduleTimer(taskId: string): ReturnType<typeof setTimeout> {
    const timer = setTimeout(() => {
      void this.onTimeout(taskId);
    }, this.options.stallTimeoutMs);
    timer.unref?.();
    return timer;
  }

  private clearTimer(taskId: string): void {
    const tracked = this.tracked.get(taskId);
    if (tracked !== undefined) clearTimeout(tracked.timer);
  }

  private async onTimeout(taskId: string): Promise<void> {
    const tracked = this.tracked.get(taskId);
    if (tracked === undefined) return;
    const silentMs = this.now() - tracked.lastHeartbeatAt;
    this.untrack(taskId);
    const event: StallEvent = { taskId, sessionId: tracked.sessionId, silentMs };
    await this.options.board.publish({
      from: 'host',
      to: 'coordinator',
      kind: 'STALL',
      taskId,
      summary: `Worker ${tracked.sessionId} stalled on task ${taskId} after ${silentMs}ms of silence`,
    });
    await this.options.onStall?.(event);
  }
}
