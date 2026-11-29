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
export declare class StallWatchdog {
    private readonly options;
    private readonly tracked;
    private readonly now;
    constructor(options: StallWatchdogOptions);
    track(taskId: string, sessionId: string): void;
    heartbeat(taskId: string): void;
    untrack(taskId: string): void;
    isTracking(taskId: string): boolean;
    stopAll(): void;
    private scheduleTimer;
    private clearTimer;
    private onTimeout;
}
//# sourceMappingURL=monitor.d.ts.map