export class StallWatchdog {
    options;
    tracked = new Map();
    now;
    constructor(options) {
        this.options = options;
        this.now = options.now ?? Date.now;
    }
    track(taskId, sessionId) {
        this.clearTimer(taskId);
        this.tracked.set(taskId, {
            sessionId,
            lastHeartbeatAt: this.now(),
            timer: this.scheduleTimer(taskId),
        });
    }
    heartbeat(taskId) {
        const tracked = this.tracked.get(taskId);
        if (tracked === undefined)
            return;
        this.clearTimer(taskId);
        const refreshed = {
            ...tracked,
            lastHeartbeatAt: this.now(),
            timer: this.scheduleTimer(taskId),
        };
        this.tracked.set(taskId, refreshed);
    }
    untrack(taskId) {
        this.clearTimer(taskId);
        this.tracked.delete(taskId);
    }
    isTracking(taskId) {
        return this.tracked.has(taskId);
    }
    stopAll() {
        for (const taskId of this.tracked.keys())
            this.clearTimer(taskId);
        this.tracked.clear();
    }
    scheduleTimer(taskId) {
        const timer = setTimeout(() => {
            void this.onTimeout(taskId);
        }, this.options.stallTimeoutMs);
        timer.unref?.();
        return timer;
    }
    clearTimer(taskId) {
        const tracked = this.tracked.get(taskId);
        if (tracked !== undefined)
            clearTimeout(tracked.timer);
    }
    async onTimeout(taskId) {
        const tracked = this.tracked.get(taskId);
        if (tracked === undefined)
            return;
        const silentMs = this.now() - tracked.lastHeartbeatAt;
        this.untrack(taskId);
        const event = { taskId, sessionId: tracked.sessionId, silentMs };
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
//# sourceMappingURL=monitor.js.map