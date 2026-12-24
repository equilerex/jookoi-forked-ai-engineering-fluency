import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { JsonlTail } from './jsonlTail';
import { isProcessAlive } from './processes';
import { applyCopilotEvent, TimelineBuilder } from './timeline';
import { AdapterResult, AttentionAdapter, MAX_SESSION_AGE_MS, SessionSnapshot } from './types';
import { endsWithQuestion, questionFrom, shorten, shortenFromEnd } from './text';

/**
 * Reads `~/.copilot/session-state/<id>/events.jsonl`. Event names come from the schema bundled with
 * Copilot CLI 1.0.129. Only appended bytes are read, because these files grow to many megabytes.
 */

type Fields = Record<string, any>;
interface PendingCall { toolName: string; question: string; at: number }
interface PendingApproval { summary: string; toolCallId?: string; at: number }

const QUESTION_TOOLS = new Set(['ask_user', 'ask_permission']);
const SLOW_TOOL_MS = 60_000;
/** A turn that ended right after a tool call normally continues, so wait before calling it finished. */
const TURN_SETTLE_MS = 20_000;
/** Enough recent steps to match a tool result to its call. */
const OVERVIEW_STEPS = 60;

function describePermission(request: Fields): string {
    const target = request.fullCommandText ?? request.fileName ?? request.path ?? request.url
        ?? request.toolTitle ?? request.toolName;
    return shorten(target) || shorten(request.intention) || 'Permission needed';
}

/** What one session's events add up to so far. */
class CopilotSession {
    folder = '';
    knownEvents = 0;
    readonly tail: JsonlTail;
    readonly timeline = new TimelineBuilder(OVERVIEW_STEPS);
    private calls = new Map<string, PendingCall>();
    private approvals = new Map<string, PendingApproval>();
    private turnOpen = false;
    private ended = false;
    private changedAt = 0;
    private lastText = '';
    private lastMessageCalledTools = false;
    private firstRequest = '';
    private failure = '';

    constructor(file: string) {
        this.tail = new JsonlTail(file, event => {
            if (typeof event.type !== 'string') { return; }
            const at = Date.parse(event.timestamp);
            const data = event.data ?? {};
            this.apply(event.type, data, Number.isFinite(at) ? at : this.changedAt, Boolean(event.agentId ?? data.parentToolCallId));
            applyCopilotEvent(this.timeline, event);
        });
    }

    private apply(type: string, data: Fields, at: number, fromSubagent: boolean): void {
        this.knownEvents += 1;
        switch (type) {
            case 'session.start':
            case 'session.resume':
                this.folder = data.context?.cwd ?? this.folder;
                this.ended = false;
                this.clearPending();
                // A resumed session still ends with its old message, which is no news.
                this.lastText = '';
                this.lastMessageCalledTools = false;
                this.changedAt = at;
                return;
            case 'session.context_changed':
                this.folder = data.cwd ?? this.folder;
                return;
            case 'permission.requested':
                this.approvals.set(String(data.requestId), {
                    summary: describePermission(data.permissionRequest ?? {}),
                    toolCallId: data.permissionRequest?.toolCallId,
                    at,
                });
                return;
            case 'permission.completed':
                this.approvals.delete(String(data.requestId));
                return;
            case 'tool.execution_start':
                this.calls.set(String(data.toolCallId), {
                    toolName: String(data.toolName ?? ''),
                    question: questionFrom(data.arguments),
                    at,
                });
                return;
            case 'tool.execution_complete':
                this.calls.delete(String(data.toolCallId));
                for (const [requestId, approval] of this.approvals) {
                    if (approval.toolCallId && approval.toolCallId === data.toolCallId) { this.approvals.delete(requestId); }
                }
                return;
            case 'abort':
                // The person stopped it themselves, so there is nothing to report.
                this.clearPending();
                this.lastText = '';
                this.changedAt = at;
                return;
            case 'session.shutdown':
                this.clearPending();
                this.ended = true;
                return;
            default:
                if (!fromSubagent) { this.applyMainTurn(type, data, at); }
        }
    }

    private applyMainTurn(type: string, data: Fields, at: number): void {
        switch (type) {
            case 'user.message':
                this.firstRequest ||= shorten(data.content, 80);
                this.openTurn(at);
                return;
            case 'assistant.turn_start':
                this.openTurn(at);
                return;
            case 'assistant.message':
                if (typeof data.content === 'string' && data.content.trim()) { this.lastText = data.content; }
                this.lastMessageCalledTools = Array.isArray(data.toolRequests) && data.toolRequests.length > 0;
                return;
            case 'session.task_complete':
                if (data.summary) { this.lastText = String(data.summary); }
                this.lastMessageCalledTools = false;
                return;
            case 'session.error':
                this.failure = shorten(data.message) || 'Stopped with an error';
                this.closeTurn(at);
                return;
            case 'assistant.turn_end':
                this.closeTurn(at);
                return;
        }
    }

    private openTurn(at: number): void {
        this.turnOpen = true;
        this.ended = false;
        this.failure = '';
        this.changedAt = at;
    }

    private closeTurn(at: number): void {
        this.turnOpen = false;
        this.changedAt = at;
    }

    private clearPending(): void {
        this.calls.clear();
        this.approvals.clear();
        this.turnOpen = false;
        this.failure = '';
    }

    snapshot(now: number): Pick<SessionSnapshot, 'state' | 'summary' | 'waitingSince' | 'title'> | undefined {
        if (this.ended) { return undefined; }
        const title = this.firstRequest;
        const approval = this.approvals.values().next().value;
        if (approval) { return { title, state: 'approval', summary: approval.summary, waitingSince: approval.at }; }

        const calls = [...this.calls.values()];
        const asked = calls.find(call => QUESTION_TOOLS.has(call.toolName));
        if (asked) { return { title, state: 'question', summary: asked.question || 'Waiting for your answer', waitingSince: asked.at }; }

        const slow = calls.find(call => now - call.at > SLOW_TOOL_MS);
        if (slow) { return { title, state: 'maybe-waiting', summary: `${shorten(slow.toolName, 60)} has been running for a while`, waitingSince: slow.at }; }

        if (this.failure) { return { title, state: 'review', summary: this.failure, waitingSince: this.changedAt }; }
        const mayContinue = this.lastMessageCalledTools && now - this.changedAt < TURN_SETTLE_MS;
        if (this.turnOpen || calls.length > 0 || mayContinue) {
            return { title, state: 'running', summary: '', waitingSince: this.changedAt };
        }
        if (!this.lastText) { return { title, state: 'idle', summary: '', waitingSince: this.changedAt }; }
        return {
            title,
            state: endsWithQuestion(this.lastText) ? 'question' : 'review',
            summary: shortenFromEnd(this.lastText),
            waitingSince: this.changedAt,
        };
    }
}

/** Copilot keeps `inuse.<pid>.lock` in the folder while a session is open. Without one there is nothing to go by. */
async function findProcess(folder: string): Promise<{ hasEnded: boolean; pid?: number }> {
    const pids = (await fs.promises.readdir(folder))
        .map(name => Number(/^inuse\.(\d+)\.lock$/.exec(name)?.[1]))
        .filter(pid => pid > 0);
    const pid = pids.find(isProcessAlive);
    return { hasEnded: pids.length > 0 && pid === undefined, pid };
}

async function readWorkspaceFile(folder: string): Promise<{ cwd: string; name: string }> {
    const content = await fs.promises.readFile(path.join(folder, 'workspace.yaml'), 'utf8').catch(() => '');
    const field = (name: string): string =>
        (new RegExp(`^${name}:[ \\t]*(.+)$`, 'm').exec(content)?.[1] ?? '').trim().replace(/^(["'])(.*)\1$/, '$2');
    return { cwd: field('cwd'), name: field('name') || field('summary') };
}

export class CopilotAttentionAdapter implements AttentionAdapter {
    readonly tool = 'copilot';
    readonly toolName = 'Copilot';
    private sessions = new Map<string, CopilotSession>();

    constructor(private readonly home = process.env.COPILOT_HOME?.trim() || path.join(os.homedir(), '.copilot')) {}

    async read(now: number): Promise<AdapterResult> {
        const root = path.join(this.home, 'session-state');
        let names: string[];
        try {
            names = await fs.promises.readdir(root);
        } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            return code === 'ENOENT'
                ? { health: 'not-installed', sessions: [] }
                : { health: 'unreadable', detail: `session-state: ${code}`, sessions: [] };
        }

        const results = await Promise.all(names.map(name => this.readSession(root, name, now)));
        const active = [...this.sessions.values()];
        const sessions = results.flatMap(result => result.snapshot ?? []);
        const failure = results.find(result => result.failure)?.failure;
        if (failure) { return { health: 'unreadable', detail: failure, sessions }; }
        const hasContent = active.some(session => session.tail.bytesRead > 0);
        if (hasContent && active.every(session => session.knownEvents === 0)) {
            return { health: 'unknown-format', detail: 'events.jsonl has no events this version understands', sessions };
        }
        return { health: 'ok', sessions };
    }

    private async readSession(root: string, sessionId: string, now: number): Promise<{ snapshot?: SessionSnapshot; failure?: string }> {
        const folder = path.join(root, sessionId);
        const file = path.join(folder, 'events.jsonl');
        const stat = await fs.promises.stat(file).catch(() => undefined);
        if (!stat || now - stat.mtimeMs > MAX_SESSION_AGE_MS) {
            this.sessions.delete(sessionId);
            return {};
        }

        let session = this.sessions.get(sessionId) ?? new CopilotSession(file);
        try {
            if (await session.tail.read(stat) === 'replaced') {
                session = new CopilotSession(file);
                await session.tail.read(stat);
            }
            this.sessions.set(sessionId, session);
            const current = session.snapshot(now);
            const { hasEnded, pid } = await findProcess(folder);
            if (!current || hasEnded) { return {}; }
            const workspace = await readWorkspaceFile(folder);
            return {
                snapshot: {
                    tool: this.tool,
                    toolName: this.toolName,
                    sessionId,
                    folder: session.folder || workspace.cwd,
                    ...current,
                    title: shorten(workspace.name, 80) || current.title,
                    sessionFile: file,
                    resumeCommand: `copilot --resume ${sessionId}`,
                    pid,
                    latestStep: session.timeline.latest(),
                    progress: session.tail.bytesRead,
                },
            };
        } catch (error) {
            // Half-read content cannot be trusted, so start over on the next pass.
            this.sessions.delete(sessionId);
            return { failure: `events.jsonl: ${(error as NodeJS.ErrnoException).code ?? 'read failed'}` };
        }
    }
}
