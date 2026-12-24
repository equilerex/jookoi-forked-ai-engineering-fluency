export type SessionState = 'approval' | 'question' | 'review' | 'maybe-waiting' | 'running' | 'idle';

export type StepKind = 'user' | 'thinking' | 'message' | 'tool' | 'approval' | 'error';

export interface SessionSnapshot {
    /** Stable tool id, for example `copilot`. */
    tool: string;
    toolName: string;
    sessionId: string;
    /** Working directory, empty when unknown. */
    folder: string;
    title: string;
    state: SessionState;
    /** The question, pending command or last message. */
    summary: string;
    /** The whole last message as the agent wrote it, usually Markdown. Set when the turn has ended. */
    message?: string;
    /** When this state began. Must stay the same across reads until the state changes. */
    waitingSince: number;
    /** Transcript the existing session viewer can open. */
    sessionFile?: string;
    resumeCommand?: string;
    /** Process of an open session, to find its window. */
    pid?: number;
    /** The status the tool itself reports, for tools that can be answered from here. */
    liveStatus?: 'busy' | 'waiting' | 'idle';
    /** Fingerprints of tool calls without a result yet, see `callFingerprint`. */
    openCalls?: string[];
    /** The same for each subagent that waits for an answer, by its id. */
    agentCalls?: Record<string, string[]>;
    /** What the session did last, for the overview. */
    latestStep?: { kind: StepKind; text: string; at: number };
    /** Grows whenever the transcript does, so an open live view knows to fetch more. */
    progress?: number;
}

export type AdapterHealth = 'ok' | 'not-installed' | 'unreadable' | 'unknown-format';

export interface AdapterResult {
    health: AdapterHealth;
    detail?: string;
    sessions: SessionSnapshot[];
}

/** Turns one tool's own files into snapshots. Never writes to that tool's folder. */
export interface AttentionAdapter {
    readonly tool: string;
    readonly toolName: string;
    read(now: number): Promise<AdapterResult>;
}

export interface ToolStatus {
    tool: string;
    toolName: string;
    health: AdapterHealth;
    detail?: string;
}

export interface AttentionConfig {
    /** Send empty web pushes when no page is open. */
    push: boolean;
    /** Put the question or command in the notification text. */
    preview: boolean;
    tools: Record<string, { source: 'files' | 'off' }>;
}

/** Sessions untouched for longer than this are ignored. */
export const MAX_SESSION_AGE_MS = 12 * 60 * 60 * 1000;

export const sessionKey = (session: Pick<SessionSnapshot, 'tool' | 'sessionId'>): string =>
    `${session.tool}:${session.sessionId}`;

export const isBlocked = (state: SessionState): boolean => state === 'approval' || state === 'question';
