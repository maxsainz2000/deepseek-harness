import type { BoardEvent } from '../types.js';
export declare class BoardBroadcastError extends Error {
    constructor(recipient: string);
}
export interface WaitForEventOptions {
    timeoutMs?: number;
    signal?: AbortSignal;
    filter?: (event: BoardEvent) => boolean;
}
export declare class BoardEventBus {
    private readonly events;
    private readonly boardPath;
    private writeChain;
    private hydrated;
    private lastSeq;
    constructor(boardPath: string);
    private hydrate;
    publish(input: Omit<BoardEvent, 'seq' | 'ts'> & {
        ts?: string;
    }): Promise<BoardEvent>;
    readSince(cursor: number, limit?: number): Promise<BoardEvent[]>;
    readTail(limit?: number): Promise<BoardEvent[]>;
    waitForEvent(cursor: number, options?: WaitForEventOptions): Promise<BoardEvent[]>;
}
//# sourceMappingURL=board.d.ts.map