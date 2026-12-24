import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import type { DatabaseSync } from 'node:sqlite';
import { JsonlTail } from './jsonlTail';
import { ProtoMessage } from './protobuf';
import { endsWithQuestion, questionFrom, shorten, shortenFromEnd } from './text';
import { createAntigravityReader, describeToolCall, TimelineBuilder } from './timeline';
import { AdapterResult, AttentionAdapter, MAX_SESSION_AGE_MS, SessionSnapshot } from './types';

/**
 * Reads Antigravity CLI (`agy`) conversations. State comes from `conversation_summaries.db` and
 * `conversations/<id>.db`, progress from `brain/<id>/.system_generated/logs/transcript.jsonl`.
 * The databases are undocumented. The numbers below were observed with `agy` 1.5.5, so anything
 * unexpected is reported as `unknown-format` and not guessed at.
 */

const STEP_USER_INPUT = 14;
const STEP_RESPONSE = 15;
const STATUS_WAITING = 9;
const FINISHED_STATUSES = new Set([3, 4, 5, 6, 7, 12]);
const HIGHEST_KNOWN_STATUS = 12;

const FIELD = {
    metadata: 5,
    metadataCreatedAt: 1,
    metadataEndedAt: 8,
    metadataToolCall: 4,
    toolName: 2,
    toolArguments: 3,
    userInput: 19,
    userInputText: 2,
    response: 20,
    responseText: 1,
    requestedInteraction: 56,
    interactionElicitation: 20,
    interactionQuestion: 22,
};

const REQUIRED_COLUMNS = {
    conversation_summaries: ['conversation_id', 'title', 'workspace_uris', 'status'],
    steps: ['idx', 'step_type', 'status', 'step_payload'],
};

const OPTIONAL_SUMMARY_COLUMNS = ['parent_conversation_id', 'killed', 'not_fully_idle'];

const OVERVIEW_STEPS = 60;
const ID_PATTERN = /^[0-9a-f-]{36}$/i;
/** A closed session loses its lock file. Recent changes still count, in case a version has no locks. */
const LOCK_GRACE_MS = 10 * 60 * 1000;

type Row = Record<string, unknown>;
type StepState = Pick<SessionSnapshot, 'state' | 'summary' | 'waitingSince'>;
interface CachedConversation { fingerprint: string; runStatus: string; state: StepState }
interface Progress { tail: JsonlTail; timeline: TimelineBuilder }

class UnknownFormatError extends Error {}

/**
 * Opens a database for reading. Without a `-wal` file nobody is writing, and `immutable` then keeps
 * SQLite from creating its own helper files in the tool's folder.
 */
function openDatabase(file: string): DatabaseSync {
    // Loaded on demand: a Node without it should only cost this adapter, not the server.
    const { DatabaseSync: Database } = require('node:sqlite') as typeof import('node:sqlite');
    if (!fs.existsSync(`${file}-wal`)) {
        try {
            return new Database(`${pathToFileURL(file).href}?immutable=1`, { readOnly: true });
        } catch {
            // Older Node versions take only plain paths.
        }
    }
    return new Database(file, { readOnly: true });
}

/** Opened per query and closed at once, so the CLI is never kept waiting. */
function queryDatabase<T>(file: string, table: keyof typeof REQUIRED_COLUMNS, read: (database: DatabaseSync, columns: Set<unknown>) => T): T {
    const database = openDatabase(file);
    try {
        const columns = new Set(database.prepare(`SELECT name FROM pragma_table_info('${table}')`).all().map(row => row.name));
        const missing = REQUIRED_COLUMNS[table].filter(column => !columns.has(column));
        if (missing.length > 0) { throw new UnknownFormatError(`${table} has no ${missing.join(', ')}`); }
        return read(database, columns);
    } finally {
        database.close();
    }
}

/** Only columns in use, because Node fails on numbers above 2^53 in any column it reads. */
function readSummaries(database: DatabaseSync, columns: Set<unknown>): Row[] {
    const wanted = [...REQUIRED_COLUMNS.conversation_summaries, ...OPTIONAL_SUMMARY_COLUMNS.filter(column => columns.has(column))];
    return database.prepare(`SELECT ${wanted.join(', ')} FROM conversation_summaries`).all() as Row[];
}

const timeOf = (metadata: ProtoMessage, field: number): number | undefined => {
    const seconds = metadata.message(field).number(1);
    return seconds ? seconds * 1000 : undefined;
};

function parseStep(row: Row): ProtoMessage {
    try {
        return ProtoMessage.parse(row.step_payload instanceof Uint8Array ? row.step_payload : new Uint8Array());
    } catch {
        return ProtoMessage.parse(new Uint8Array());
    }
}

function describeWaitingStep(row: Row, firstSeenAt: number): StepState {
    const step = parseStep(row);
    const metadata = step.message(FIELD.metadata);
    const interaction = step.message(FIELD.requestedInteraction);
    const toolCall = metadata.message(FIELD.metadataToolCall);
    let input: unknown;
    try {
        input = JSON.parse(toolCall.text(FIELD.toolArguments));
    } catch {
        input = undefined;
    }
    const isQuestion = interaction.has(FIELD.interactionQuestion) || interaction.has(FIELD.interactionElicitation);
    return {
        state: isQuestion ? 'question' : 'approval',
        summary: isQuestion
            ? questionFrom(input) || 'Waiting for your answer'
            : [toolCall.text(FIELD.toolName), describeToolCall(input)].filter(Boolean).join(': ') || 'Permission needed',
        waitingSince: timeOf(metadata, FIELD.metadataCreatedAt) ?? firstSeenAt,
    };
}

function readStepState(database: DatabaseSync, runStatus: string, stillBusy: boolean, now: number): StepState {
    const waiting = database.prepare('SELECT status, step_payload FROM steps WHERE status = ? ORDER BY idx DESC LIMIT 1').get(STATUS_WAITING);
    // An interrupted conversation can keep a waiting step although nothing runs any more.
    if (waiting && runStatus !== 'CASCADE_RUN_STATUS_IDLE') { return describeWaitingStep(waiting, now); }

    const latest = database.prepare('SELECT step_type, status, step_payload FROM steps ORDER BY idx DESC LIMIT 40').all() as Row[];
    if (latest.some(row => Number(row.status) > HIGHEST_KNOWN_STATUS)) { throw new UnknownFormatError('steps has an unknown status'); }
    const isRunning = /_(RUNNING|BUSY|CANCELING)$/.test(runStatus) || stillBusy
        || latest[0]?.step_type === STEP_USER_INPUT || latest.some(row => !FINISHED_STATUSES.has(Number(row.status)) && Number(row.status) !== STATUS_WAITING);
    const newestStep = latest[0] ? parseStep(latest[0]).message(FIELD.metadata) : undefined;
    const changedAt = (newestStep && (timeOf(newestStep, FIELD.metadataEndedAt) ?? timeOf(newestStep, FIELD.metadataCreatedAt))) ?? now;
    if (isRunning) { return { state: 'running', summary: '', waitingSince: changedAt }; }

    const response = latest.find(row => row.step_type === STEP_RESPONSE);
    const text = response ? parseStep(response).message(FIELD.response).text(FIELD.responseText) : '';
    if (!text) { return { state: 'idle', summary: '', waitingSince: changedAt }; }
    return { state: endsWithQuestion(text) ? 'question' : 'review', summary: shortenFromEnd(text), waitingSince: changedAt };
}

function firstFolder(workspaceUris: unknown): string {
    try {
        const uris: unknown = JSON.parse(String(workspaceUris));
        const uri = Array.isArray(uris) ? uris.find(item => typeof item === 'string' && item.startsWith('file:')) : undefined;
        return uri ? fileURLToPath(uri) : '';
    } catch {
        return '';
    }
}

const statOf = (file: string): Promise<fs.Stats | undefined> => fs.promises.stat(file).catch(() => undefined);

export class AntigravityAttentionAdapter implements AttentionAdapter {
    readonly tool = 'antigravity';
    readonly toolName = 'Antigravity';
    private conversations = new Map<string, CachedConversation>();
    private progress = new Map<string, Progress>();

    constructor(private readonly home = path.join(os.homedir(), '.gemini', 'antigravity-cli')) {}

    async read(now: number): Promise<AdapterResult> {
        const summariesFile = path.join(this.home, 'conversation_summaries.db');
        if (!await statOf(summariesFile)) {
            return await statOf(this.home)
                ? { health: 'unknown-format', detail: 'conversation_summaries.db is missing', sessions: [] }
                : { health: 'not-installed', sessions: [] };
        }
        let rows: Row[];
        try {
            rows = queryDatabase(summariesFile, 'conversation_summaries', readSummaries);
        } catch (error) {
            return { ...this.describeFailure(error), sessions: [] };
        }

        const hasLocks = await statOf(path.join(this.home, 'presence')) !== undefined;
        const sessions: SessionSnapshot[] = [];
        let failure: Pick<AdapterResult, 'health' | 'detail'> = { health: 'ok' };
        for (const row of rows) {
            try {
                const snapshot = await this.readConversation(row, hasLocks, now);
                if (snapshot) { sessions.push(snapshot); }
            } catch (error) {
                failure = this.describeFailure(error);
            }
        }
        return { ...failure, sessions };
    }

    private describeFailure(error: unknown): Pick<AdapterResult, 'health' | 'detail'> {
        const { message, code } = error as NodeJS.ErrnoException;
        return error instanceof UnknownFormatError
            ? { health: 'unknown-format', detail: message }
            : { health: 'unreadable', detail: `database: ${code ?? 'read failed'}` };
    }

    private async readConversation(row: Row, hasLocks: boolean, now: number): Promise<SessionSnapshot | undefined> {
        const id = String(row.conversation_id);
        if (!ID_PATTERN.test(id) || row.killed === 1) { return undefined; }
        const file = path.join(this.home, 'conversations', `${id}.db`);
        const [main, wal] = await Promise.all([statOf(file), statOf(`${file}-wal`)]);
        const modifiedAt = Math.max(main?.mtimeMs ?? 0, wal?.mtimeMs ?? 0);
        const lockMissing = hasLocks && !await statOf(path.join(this.home, 'presence', `${id}.lock`));
        if (!main || now - modifiedAt > MAX_SESSION_AGE_MS || (lockMissing && now - modifiedAt > LOCK_GRACE_MS)) {
            this.conversations.delete(id);
            this.progress.delete(id);
            return undefined;
        }

        const runStatus = String(row.status ?? '');
        const fingerprint = [main.size, main.mtimeMs, wal?.size, wal?.mtimeMs, runStatus, row.not_fully_idle].join('|');
        let conversation = this.conversations.get(id);
        if (conversation?.fingerprint !== fingerprint) {
            const state = queryDatabase(file, 'steps', database => readStepState(database, runStatus, row.not_fully_idle === 1, now));
            const previous = conversation?.state;
            // Steps without a timestamp fall back to `now`, which must not move while nothing changed.
            if (previous && previous.state === state.state && previous.summary === state.summary && state.waitingSince === now) {
                state.waitingSince = previous.waitingSince;
            }
            conversation = { fingerprint, runStatus, state };
            this.conversations.set(id, conversation);
        }
        const isSubagent = typeof row.parent_conversation_id === 'string' && row.parent_conversation_id !== '';
        if (isSubagent && conversation.state.state !== 'approval') { return undefined; }

        const transcript = path.join(this.home, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl');
        const progress = await this.readProgress(id, transcript);
        return {
            tool: this.tool,
            toolName: this.toolName,
            sessionId: id,
            folder: firstFolder(row.workspace_uris),
            title: shorten(row.title, 80),
            ...conversation.state,
            sessionFile: progress ? transcript : undefined,
            latestStep: progress?.timeline.latest(),
            progress: progress?.tail.bytesRead,
        };
    }

    private async readProgress(id: string, transcript: string): Promise<Progress | undefined> {
        const stat = await statOf(transcript);
        if (!stat) { return undefined; }
        let progress = this.progress.get(id) ?? createProgress(transcript);
        if (await progress.tail.read(stat) === 'replaced') {
            progress = createProgress(transcript);
            await progress.tail.read(stat);
        }
        this.progress.set(id, progress);
        return progress;
    }
}

function createProgress(transcript: string): Progress {
    const timeline = new TimelineBuilder(OVERVIEW_STEPS);
    return { timeline, tail: new JsonlTail(transcript, createAntigravityReader(timeline)) };
}
