import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { pathToFileURL } from 'url';
import { DatabaseSync } from 'node:sqlite';

export const makeFolder = (): string => fs.mkdtempSync(path.join(os.tmpdir(), 'attention-test-'));

export type CopilotEvent = [type: string, secondsAgo: number, data?: object, extra?: object];

export const copilotLines = (events: CopilotEvent[], now = Date.now()): string => events
    .map(([type, secondsAgo, data = {}, extra = {}]) => `${JSON.stringify({ type, timestamp: new Date(now - secondsAgo * 1000).toISOString(), data, ...extra })}\n`)
    .join('');

export function writeCopilotSession(home: string, id: string, events: CopilotEvent[]): string {
    const folder = path.join(home, 'session-state', id);
    fs.mkdirSync(folder, { recursive: true });
    const file = path.join(folder, 'events.jsonl');
    fs.writeFileSync(file, copilotLines(events));
    return file;
}

// A minimal protobuf writer, enough to build the steps the adapter reads.
function varint(value: number): number[] {
    const bytes: number[] = [];
    let rest = value;
    while (rest >= 128) {
        bytes.push((rest % 128) + 128);
        rest = Math.floor(rest / 128);
    }
    return [...bytes, rest];
}

export function message(fields: { [field: number]: number | string | Uint8Array }): Uint8Array {
    return Uint8Array.from(Object.entries(fields).flatMap(([field, value]) => {
        if (typeof value === 'number') { return [...varint(Number(field) * 8), ...varint(value)]; }
        const bytes = typeof value === 'string' ? Buffer.from(value) : value;
        return [...varint(Number(field) * 8 + 2), ...varint(bytes.length), ...bytes];
    }));
}

export interface AntigravityStep { type: number; status: number; payload: Uint8Array }

const stepMetadata = (secondsAgo: number, tool?: { name: string; input: object }): Uint8Array => {
    const created = message({ 1: Math.floor(Date.now() / 1000) - secondsAgo });
    return tool ? message({ 1: created, 4: message({ 1: 'call-1', 2: tool.name, 3: JSON.stringify(tool.input) }) }) : message({ 1: created });
};

export const responseStep = (text: string, secondsAgo = 5): AntigravityStep =>
    ({ type: 15, status: 3, payload: message({ 1: 15, 4: 3, 5: stepMetadata(secondsAgo), 20: message({ 1: text }) }) });

export const waitingStep = (kind: 'approval' | 'question', tool: { name: string; input: object }, secondsAgo = 5): AntigravityStep =>
    ({ type: 21, status: 9, payload: message({ 1: 21, 4: 9, 5: stepMetadata(secondsAgo, tool), 56: message({ [kind === 'question' ? 22 : 5]: message({ 1: 1 }) }) }) });

export interface Conversation { id: string; title?: string; status: 'IDLE' | 'RUNNING'; steps: AntigravityStep[]; folder?: string; parent?: string; transcript?: object[] }

/** Leaves the databases open, as the running CLI does. Call the returned function to close them. */
export function writeAntigravity(home: string, conversations: Conversation[]): () => void {
    for (const folder of ['conversations', 'presence']) { fs.mkdirSync(path.join(home, folder), { recursive: true }); }
    const summaries = new DatabaseSync(path.join(home, 'conversation_summaries.db'));
    summaries.exec(`PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS conversation_summaries(conversation_id TEXT PRIMARY KEY, title TEXT,
        workspace_uris TEXT, status TEXT, parent_conversation_id TEXT, last_modified_time TEXT, killed INTEGER, not_fully_idle INTEGER)`);
    const open = [summaries];
    for (const conversation of conversations) {
        summaries.prepare('INSERT OR REPLACE INTO conversation_summaries VALUES(?,?,?,?,?,?,0,0)').run(conversation.id, conversation.title ?? 'Title',
            JSON.stringify([pathToFileURL(conversation.folder ?? '/repos/demo').href]), `CASCADE_RUN_STATUS_${conversation.status}`, conversation.parent ?? '', '');
        const database = new DatabaseSync(path.join(home, 'conversations', `${conversation.id}.db`));
        database.exec('PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS steps(idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_format INTEGER, step_payload BLOB); DELETE FROM steps');
        conversation.steps.forEach((step, index) => database.prepare('INSERT INTO steps VALUES(?,?,?,0,?)').run(index, step.type, step.status, step.payload));
        open.push(database);
        fs.writeFileSync(path.join(home, 'presence', `${conversation.id}.lock`), '');
        if (conversation.transcript) {
            const logs = path.join(home, 'brain', conversation.id, '.system_generated', 'logs');
            fs.mkdirSync(logs, { recursive: true });
            fs.writeFileSync(path.join(logs, 'transcript.jsonl'), conversation.transcript.map(entry => `${JSON.stringify(entry)}\n`).join(''));
        }
    }
    return () => open.forEach(database => database.close());
}

export function writeClaudeSession(home: string, id: string, session: object, entries: object[], pid = process.pid): string {
    const project = path.join(home, 'projects', '-repos-demo');
    for (const folder of [project, path.join(home, 'sessions')]) { fs.mkdirSync(folder, { recursive: true }); }
    const now = Date.now();
    fs.writeFileSync(path.join(home, 'sessions', `${pid}.json`), JSON.stringify({ pid, sessionId: id, cwd: '/repos/demo', startedAt: now - 60_000, statusUpdatedAt: now - 5_000, ...session }));
    const file = path.join(project, `${id}.jsonl`);
    fs.writeFileSync(file, entries.map(entry => `${JSON.stringify({ timestamp: new Date(now - 6_000).toISOString(), ...entry })}\n`).join(''));
    return file;
}
