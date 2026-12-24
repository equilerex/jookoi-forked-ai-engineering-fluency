import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { JsonlTail } from './jsonlTail';
import { isProcessAlive } from './processes';
import { callFingerprint, lastMessage, questionFrom, shorten } from './text';
import { applyClaudeEntry, claudeUserText, describeToolCall, TimelineBuilder } from './timeline';
import { AdapterResult, AttentionAdapter, SessionSnapshot } from './types';

/**
 * Reads Claude Code sessions. `sessions/<pid>.json` holds the live status of each running session, with
 * the same fields as `claude agents --json` (https://code.claude.com/docs/en/agent-view). That command
 * is the supported interface, but starting it every two seconds costs too much. The transcript in
 * `projects/<folder>/<id>.jsonl` adds what the session is doing.
 */

type Fields = Record<string, any>;
type StepState = Pick<SessionSnapshot, 'state' | 'summary' | 'message' | 'waitingSince'>;

const OVERVIEW_STEPS = 60;
const KNOWN_STATUSES = new Set(['busy', 'waiting', 'idle']);
const WAITING_LABELS: Record<string, string> = {
    'permission prompt': 'Permission needed',
    'sandbox request': 'Wants to leave the sandbox',
    'worker request': 'A background worker needs an answer',
};

/** Tool calls of one conversation that have no result yet. */
class OpenCalls {
    private calls = new Map<string, { name: string; input: unknown; fingerprint?: string }>();

    apply(entry: Fields): void {
        const blocks: Fields[] = Array.isArray(entry.message?.content) ? entry.message.content : [];
        for (const block of blocks) {
            if (entry.type === 'assistant' && block.type === 'tool_use') { this.calls.set(String(block.id), { name: String(block.name), input: block.input }); }
            if (entry.type === 'user' && block.type === 'tool_result') { this.calls.delete(String(block.tool_use_id)); }
        }
    }

    clear(): void { this.calls.clear(); }

    get newest(): { name: string; input: unknown } | undefined { return [...this.calls.values()].at(-1); }

    fingerprints(): string[] {
        return [...this.calls.values()].map(call => call.fingerprint ??= callFingerprint(call.name, call.input));
    }
}

/** What one transcript adds up to so far. */
class ClaudeTranscript {
    readonly tail: JsonlTail;
    readonly timeline = new TimelineBuilder(OVERVIEW_STEPS);
    title = '';
    private firstRequest = '';
    readonly calls = new OpenCalls();
    private lastText = '';
    private lastTextAt = 0;

    constructor(readonly file: string) {
        this.tail = new JsonlTail(file, entry => {
            this.apply(entry);
            applyClaudeEntry(this.timeline, entry);
        });
    }

    private apply(entry: Fields): void {
        if (entry.type === 'custom-title' && entry.customTitle) { this.title = String(entry.customTitle); }
        if (entry.type === 'ai-title' && entry.aiTitle) { this.title ||= String(entry.aiTitle); }
        if (entry.isSidechain) { return; }
        const blocks: Fields[] = Array.isArray(entry.message?.content) ? entry.message.content : [];
        if (entry.type === 'user') {
            const request = claudeUserText(entry);
            if (request) {
                this.firstRequest ||= request;
                this.lastText = '';
                this.calls.clear();
            }
        } else if (entry.type === 'assistant') {
            for (const block of blocks) {
                if (block.type === 'text' && block.text?.trim()) {
                    this.lastText = block.text;
                    this.lastTextAt = Date.parse(entry.timestamp) || this.lastTextAt;
                }
            }
        }
        this.calls.apply(entry);
    }

    get displayTitle(): string { return shorten(this.title || this.firstRequest, 80); }

    describePendingCall(): string {
        const call = this.calls.newest;
        if (!call) { return ''; }
        return questionFrom(call.input) || [call.name, describeToolCall(call.input)].filter(Boolean).join(': ');
    }

    finishedState(startedAt: number, idleSince: number): StepState {
        // A resumed session still ends with its old message, which is no news.
        if (!this.lastText || this.lastTextAt < startedAt) { return { state: 'idle', summary: '', waitingSince: idleSince }; }
        return { ...lastMessage(this.lastText), waitingSince: this.lastTextAt };
    }
}

function stateOf(session: Fields, transcript: ClaudeTranscript | undefined): StepState {
    const waitingSince = Number(session.statusUpdatedAt ?? session.updatedAt ?? session.startedAt) || 0;
    if (session.status === 'busy') { return { state: 'running', summary: '', waitingSince }; }
    if (session.status === 'idle') {
        return transcript?.finishedState(Number(session.startedAt) || 0, waitingSince) ?? { state: 'idle', summary: '', waitingSince };
    }
    const reason = String(session.waitingFor ?? '');
    // Usually a menu the person opened in the session.
    if (reason === 'dialog open') { return { state: 'maybe-waiting', summary: 'A dialog is open', waitingSince }; }
    const label = WAITING_LABELS[reason];
    return {
        state: label ? 'approval' : 'question',
        summary: transcript?.describePendingCall() || label || 'Waiting for your answer',
        waitingSince,
    };
}

/** One session can be open in two terminals. The process that needs the person most speaks for it. */
function mergeSameSession(sessions: SessionSnapshot[]): SessionSnapshot[] {
    const urgency = ({ liveStatus }: SessionSnapshot): number => liveStatus === 'waiting' ? 2 : liveStatus === 'busy' ? 1 : 0;
    const merged = new Map<string, SessionSnapshot>();
    for (const session of sessions) {
        const other = merged.get(session.sessionId);
        const isMoreUrgent = !other || urgency(session) - urgency(other) > 0
            || (urgency(session) === urgency(other) && session.waitingSince > other.waitingSince);
        if (isMoreUrgent) { merged.set(session.sessionId, session); }
    }
    return [...merged.values()];
}

export class ClaudeAttentionAdapter implements AttentionAdapter {
    readonly tool = 'claude';
    readonly toolName = 'Claude Code';
    private transcripts = new Map<string, ClaudeTranscript>();
    private agents = new Map<string, { tail: JsonlTail; calls: OpenCalls }>();

    /** `waitingAgents` names the subagents of a session that wait for an answer. Only their files are read. */
    constructor(
        private readonly home = process.env.CLAUDE_CONFIG_DIR?.trim() || path.join(os.homedir(), '.claude'),
        private readonly waitingAgents: (sessionId: string) => string[] = () => [],
    ) {}

    async read(): Promise<AdapterResult> {
        let names: string[];
        try {
            names = (await fs.promises.readdir(path.join(this.home, 'sessions'))).filter(name => /^\d+\.json$/.test(name));
        } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            // The folder appears with the first session.
            return code === 'ENOENT'
                ? { health: 'not-installed', sessions: [] }
                : { health: 'unreadable', detail: `sessions: ${code}`, sessions: [] };
        }

        const sessions: SessionSnapshot[] = [];
        let failure: Pick<AdapterResult, 'health' | 'detail'> = { health: 'ok' };
        for (const name of names) {
            if (!isProcessAlive(parseInt(name, 10))) { continue; }
            try {
                const session = JSON.parse(await fs.promises.readFile(path.join(this.home, 'sessions', name), 'utf8')) as Fields;
                if (typeof session.sessionId !== 'string') { continue; }
                // Opened, but nothing was asked yet: no status and no transcript.
                if (session.status === undefined && !await this.findTranscript(session.sessionId, String(session.cwd ?? ''))) { continue; }
                if (!KNOWN_STATUSES.has(session.status)) {
                    failure = { health: 'unknown-format', detail: `Unknown session status "${shorten(session.status, 40)}"` };
                    continue;
                }
                sessions.push(await this.readSession(session));
            } catch (error) {
                const code = (error as NodeJS.ErrnoException).code;
                // The session closed between listing and reading.
                if (code !== 'ENOENT') { failure = { health: 'unreadable', detail: `session: ${code ?? 'read failed'}` }; }
            }
        }
        const open = new Set(sessions.map(session => session.sessionId));
        for (const id of this.transcripts.keys()) {
            if (!open.has(id)) { this.transcripts.delete(id); }
        }
        const waiting = new Set([...open].flatMap(id => this.waitingAgents(id).map(agent => `${id}/${agent}`)));
        for (const key of this.agents.keys()) {
            if (!waiting.has(key)) { this.agents.delete(key); }
        }
        return { ...failure, sessions: mergeSameSession(sessions) };
    }

    private async readSession(session: Fields): Promise<SessionSnapshot> {
        const id: string = session.sessionId;
        const folder = typeof session.cwd === 'string' ? session.cwd : '';
        const transcript = await this.readTranscript(id, folder);
        const givenName = session.nameSource === 'derived' ? '' : shorten(session.name, 80);
        return {
            tool: this.tool,
            toolName: this.toolName,
            sessionId: id,
            folder,
            title: givenName || transcript?.displayTitle || shorten(session.name, 80),
            ...stateOf(session, transcript),
            sessionFile: transcript?.file,
            resumeCommand: `claude --resume ${id}`,
            pid: Number(session.pid) || undefined,
            liveStatus: session.status,
            openCalls: transcript?.calls.fingerprints(),
            agentCalls: transcript && await this.readAgents(id, transcript.file),
            latestStep: transcript?.timeline.latest(),
            progress: transcript?.tail.bytesRead,
        };
    }

    private async readTranscript(id: string, folder: string): Promise<ClaudeTranscript | undefined> {
        let transcript = this.transcripts.get(id);
        if (!transcript) {
            const file = await this.findTranscript(id, folder);
            if (!file) { return undefined; }
            transcript = new ClaudeTranscript(file);
        }
        if (await transcript.tail.read() === 'replaced') {
            transcript = new ClaudeTranscript(transcript.file);
            await transcript.tail.read();
        }
        this.transcripts.set(id, transcript);
        return transcript;
    }

    /** A subagent has its own transcript, next to the one of its session. One that cannot be read is left out. */
    private async readAgents(sessionId: string, sessionFile: string): Promise<Record<string, string[]>> {
        const found: Record<string, string[]> = {};
        for (const agent of this.waitingAgents(sessionId)) {
            const key = `${sessionId}/${agent}`;
            const read = async (known?: { tail: JsonlTail; calls: OpenCalls }): Promise<void> => {
                const calls = known?.calls ?? new OpenCalls();
                const tail = known?.tail ?? new JsonlTail(path.join(sessionFile.replace(/\.jsonl$/, ''), 'subagents', `agent-${agent}.jsonl`), entry => calls.apply(entry));
                if (await tail.read() === 'replaced') { return read(); }
                this.agents.set(key, { tail, calls });
                found[agent] = calls.fingerprints();
            };
            await read(this.agents.get(key)).catch(() => undefined);
        }
        return found;
    }

    /** Usually named after the working folder. A session that moved keeps the folder it started in. */
    private async findTranscript(id: string, folder: string): Promise<string | undefined> {
        const root = path.join(this.home, 'projects');
        const projects = await fs.promises.readdir(root).catch(() => [] as string[]);
        const likely = folder.replace(/[^a-zA-Z0-9]/g, '-');
        for (const project of [likely, ...projects.filter(name => name !== likely)]) {
            const file = path.join(root, project, `${id}.jsonl`);
            if (await fs.promises.stat(file).catch(() => undefined)) { return file; }
        }
        return undefined;
    }
}
