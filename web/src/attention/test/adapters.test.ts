import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { AntigravityAttentionAdapter } from '../antigravityAdapter';
import { ClaudeAttentionAdapter } from '../claudeAdapter';
import { CopilotAttentionAdapter } from '../copilotAdapter';
import { LiveTimelines } from '../liveTimelines';
import { createAntigravityReader, TimelineBuilder } from '../timeline';
import { callFingerprint, lastMessage } from '../text';
import { copilotLines, CopilotEvent, makeFolder, responseStep, waitingStep, writeAntigravity, writeClaudeSession, writeCopilotSession } from './fixtures';

const ID_A = '11111111-1111-4111-8111-111111111111';
const ID_B = '22222222-2222-4222-8222-222222222222';
const DEAD_PID = 2 ** 22 + 1;
const START: CopilotEvent = ['session.start', 600, { context: { cwd: '/repos/shop' } }];

async function readCopilot(events: CopilotEvent[]) {
    const home = makeFolder();
    writeCopilotSession(home, ID_A, events);
    const { sessions, health } = await new CopilotAttentionAdapter(home).read(Date.now());
    return { session: sessions[0], health };
}

test('Copilot: an open permission request is an approval, a completed one is not', async () => {
    const requested: CopilotEvent = ['permission.requested', 20, { requestId: 'r1', permissionRequest: { kind: 'shell', fullCommandText: 'npm publish', toolCallId: 't1' } }];
    const call: CopilotEvent = ['tool.execution_start', 21, { toolCallId: 't1', toolName: 'bash', arguments: { command: 'npm publish' } }];
    const { session } = await readCopilot([START, ['assistant.turn_start', 30], call, requested]);
    assert.equal(session.state, 'approval');
    assert.equal(session.summary, 'npm publish');
    assert.equal(session.folder, '/repos/shop');

    const answered = await readCopilot([START, ['assistant.turn_start', 30], call, requested, ['permission.completed', 10, { requestId: 'r1' }]]);
    assert.equal(answered.session.state, 'running');
});

test('Copilot: ask_user is a question, a long tool call may be waiting', async () => {
    const asked = await readCopilot([START, ['tool.execution_start', 20, { toolCallId: 't', toolName: 'ask_user', arguments: { question: 'Which database?' } }]]);
    assert.deepEqual([asked.session.state, asked.session.summary], ['question', 'Which database?']);
    const slow = await readCopilot([START, ['tool.execution_start', 90, { toolCallId: 't', toolName: 'bash' }]]);
    assert.equal(slow.session.state, 'maybe-waiting');
});

test('Copilot: a finished turn is a review, or a question when it ends with one', async () => {
    const turn = (content: string): CopilotEvent[] => [START, ['user.message', 60, { content: 'Fix the tests' }], ['assistant.message', 30, { content }], ['assistant.turn_end', 29]];
    const finished = await readCopilot(turn('All tests pass.'));
    assert.deepEqual([finished.session.state, finished.session.title], ['review', 'Fix the tests']);
    assert.equal((await readCopilot(turn('Should I also update the docs?'))).session.state, 'question');
});

test('Copilot: a turn that ends after a tool call counts as working until it stays quiet', async () => {
    const events = (secondsAgo: number): CopilotEvent[] => [START, ['assistant.message', secondsAgo, { content: 'Running it', toolRequests: [{}] }], ['assistant.turn_end', secondsAgo]];
    assert.equal((await readCopilot(events(5))).session.state, 'running');
    assert.equal((await readCopilot(events(40))).session.state, 'review');
});

test('Copilot: stopped, closed and crashed sessions do not ask for anything', async () => {
    const pending: CopilotEvent = ['permission.requested', 20, { requestId: 'r', permissionRequest: {} }];
    assert.equal((await readCopilot([START, pending, ['abort', 10, { reason: 'user' }]])).session.state, 'idle');
    assert.equal((await readCopilot([START, pending, ['session.shutdown', 10]])).session, undefined);

    const home = makeFolder();
    const file = writeCopilotSession(home, ID_A, [START, pending]);
    fs.writeFileSync(path.join(path.dirname(file), `inuse.${DEAD_PID}.lock`), '');
    assert.equal((await new CopilotAttentionAdapter(home).read(Date.now())).sessions.length, 0);
    fs.writeFileSync(path.join(path.dirname(file), `inuse.${process.pid}.lock`), '');
    assert.equal((await new CopilotAttentionAdapter(home).read(Date.now())).sessions.length, 1);
});

test('Copilot: reads only what was added, across a half-written line and a split character', async () => {
    const home = makeFolder();
    const file = writeCopilotSession(home, ID_A, [START]);
    const adapter = new CopilotAttentionAdapter(home);
    await adapter.read(Date.now());
    const line = Buffer.from(copilotLines([['tool.execution_start', 5, { toolCallId: 't', toolName: 'ask_user', arguments: { question: 'Töö?' } }]]));
    const middleOfCharacter = line.indexOf(Buffer.from('ö')) + 1;
    fs.appendFileSync(file, line.subarray(0, middleOfCharacter));
    assert.equal((await adapter.read(Date.now())).sessions[0].state, 'idle');
    fs.appendFileSync(file, line.subarray(middleOfCharacter));
    const { sessions } = await adapter.read(Date.now());
    assert.deepEqual([sessions[0].state, sessions[0].summary], ['question', 'Töö?']);
});

test('Copilot: reports a missing folder and content it does not understand', async () => {
    assert.equal((await new CopilotAttentionAdapter(path.join(makeFolder(), 'nothing')).read(Date.now())).health, 'not-installed');
    const home = makeFolder();
    const file = writeCopilotSession(home, ID_A, []);
    fs.writeFileSync(file, '{"kind":"something else"}\n');
    assert.equal((await new CopilotAttentionAdapter(home).read(Date.now())).health, 'unknown-format');
});

test('Antigravity: waiting steps become approvals and questions', async () => {
    const home = makeFolder();
    const close = writeAntigravity(home, [
        { id: ID_A, status: 'RUNNING', steps: [waitingStep('approval', { name: 'run_command', input: { CommandLine: 'git push' } })] },
        { id: ID_B, status: 'RUNNING', steps: [waitingStep('question', { name: 'ask_question', input: { questions: [{ question: 'Keep the old API?' }] } })] },
    ]);
    try {
        const { sessions, health } = await new AntigravityAttentionAdapter(home).read(Date.now());
        assert.equal(health, 'ok');
        assert.deepEqual(sessions.map(({ state, summary, folder }) => [state, summary, folder]), [
            ['approval', 'run_command: git push', path.resolve('/repos/demo')],
            ['question', 'Keep the old API?', path.resolve('/repos/demo')],
        ]);
    } finally {
        close();
    }
});

test('Antigravity: idle conversations are reviews, and an interrupted wait is not a wait', async () => {
    const home = makeFolder();
    const close = writeAntigravity(home, [
        { id: ID_A, status: 'IDLE', steps: [responseStep('Done, the build is green.')] },
        { id: ID_B, status: 'IDLE', steps: [responseStep('Earlier answer.'), waitingStep('approval', { name: 'run_command', input: {} })] },
    ]);
    try {
        const { sessions } = await new AntigravityAttentionAdapter(home).read(Date.now());
        assert.deepEqual(sessions.map(session => session.state), ['review', 'review']);
        assert.equal(sessions[0].summary, 'Done, the build is green.');
    } finally {
        close();
    }
});

test('Antigravity: an unknown status or missing column is reported, not guessed', async () => {
    const home = makeFolder();
    const close = writeAntigravity(home, [{ id: ID_A, status: 'RUNNING', steps: [{ ...responseStep('x'), status: 42 }] }]);
    try {
        assert.equal((await new AntigravityAttentionAdapter(home).read(Date.now())).health, 'unknown-format');
    } finally {
        close();
    }
});

test('Live view: keeps order, updates a tool in place and shows reasoning once', async () => {
    const home = makeFolder();
    const file = writeCopilotSession(home, ID_A, [
        ['user.message', 50, { content: 'Fix it' }],
        ['assistant.reasoning', 45, { content: 'The test is flaky.' }],
        ['assistant.message', 44, { content: 'Looking.', reasoningText: 'The test is flaky.' }],
        ['tool.execution_start', 43, { toolCallId: 't1', toolName: 'bash', arguments: { command: 'npm test' } }],
    ]);
    const timelines = new LiveTimelines({ copilot: path.join(home, 'session-state'), antigravity: '/none', claude: '/none' });
    const first = await timelines.steps(file, { timelineId: 0, revision: 0 }, false);
    assert.deepEqual(first?.steps.map(step => step.kind), ['user', 'thinking', 'message', 'tool']);
    fs.appendFileSync(file, copilotLines([['tool.execution_complete', 40, { toolCallId: 't1', success: false, error: { message: '2 failed' } }]]));
    const next = await timelines.steps(file, first!, false);
    assert.deepEqual(next?.steps.map(({ id, status, output }) => [id, status, output]), [['tool-t1', 'failed', '2 failed']]);
});

test('Live view: reads Antigravity reasoning and matches results to calls', async () => {
    const home = makeFolder();
    const close = writeAntigravity(home, [{ id: ID_A, status: 'IDLE', steps: [responseStep('ok')], transcript: [
        { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-12-24T10:00:00Z', content: '<USER_REQUEST>\nCheck it\n</USER_REQUEST><X>meta</X>' },
        { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-24T10:00:01Z', thinking: 'Search first.', tool_calls: [{ name: 'search_web', args: { query: '"docs"' } }] },
        { step_index: 2, source: 'MODEL', type: 'SEARCH_WEB', status: 'DONE', created_at: '2026-12-24T10:00:03Z', content: 'Found' },
    ] }]);
    try {
        const timelines = new LiveTimelines({ copilot: '/none', antigravity: path.join(home, 'brain'), claude: '/none' });
        const file = path.join(home, 'brain', ID_A, '.system_generated', 'logs', 'transcript.jsonl');
        const answer = await timelines.steps(file, { timelineId: 0, revision: 0 }, false);
        assert.deepEqual(answer?.steps.map(({ kind, text, output }) => [kind, text, output]), [['user', 'Check it', undefined], ['thinking', 'Search first.', undefined], ['tool', 'docs', 'Found']]);
    } finally {
        close();
    }
});

test('Live view: refuses files outside the session folders', async () => {
    const home = makeFolder();
    const timelines = new LiveTimelines({ copilot: path.join(home, 'session-state'), antigravity: path.join(home, 'brain'), claude: path.join(home, 'projects') });
    for (const file of ['/etc/passwd', path.join(home, 'session-state', '..', 'events.jsonl'), path.join(home, 'session-state', 'a', 'other.jsonl'), '']) {
        assert.equal(await timelines.steps(file, { timelineId: 0, revision: 0 }, false), undefined, file);
    }
});

test('Copilot: resuming a finished session is no news', async () => {
    const { session } = await readCopilot([START, ['assistant.message', 500, { content: 'Shall I continue?' }], ['assistant.turn_end', 499], ['session.resume', 5]]);
    assert.equal(session.state, 'idle');
});

test('Antigravity: leaves nothing behind and ignores large numbers in other columns', async () => {
    const home = makeFolder();
    writeAntigravity(home, [{ id: ID_A, status: 'IDLE', steps: [responseStep('Done.')] }])();
    const summaries = new DatabaseSync(path.join(home, 'conversation_summaries.db'));
    summaries.exec('ALTER TABLE conversation_summaries ADD COLUMN modified_ns INTEGER; UPDATE conversation_summaries SET modified_ns = 1798119213881000000');
    summaries.close();
    const { sessions, health } = await new AntigravityAttentionAdapter(home).read(Date.now());
    assert.deepEqual([health, sessions[0]?.state], ['ok', 'review']);
    const files = [...fs.readdirSync(home), ...fs.readdirSync(path.join(home, 'conversations'))];
    assert.deepEqual(files.filter(name => /-(wal|shm)$/.test(name)), []);
});

test('Antigravity: a call without a result does not shift the next ones', () => {
    const timeline = new TimelineBuilder(100);
    const read = createAntigravityReader(timeline);
    const plan = (index: number, name: string) => ({ step_index: index, type: 'PLANNER_RESPONSE', tool_calls: [{ name, args: {} }] });
    [plan(1, 'first'), plan(2, 'second'), { step_index: 3, type: 'RUN_COMMAND', status: 'DONE', content: 'result of second' }].forEach(read);
    assert.deepEqual(timeline.all().map(({ toolName, status, output }) => [toolName, status, output]), [['first', 'done', ''], ['second', 'done', 'result of second']]);
});

test('Live view: a replaced file is read again, also by two requests at once', async () => {
    const home = makeFolder();
    const file = writeCopilotSession(home, ID_A, [['user.message', 9, { content: 'one' }], ['user.message', 8, { content: 'two' }]]);
    const timelines = new LiveTimelines({ copilot: path.join(home, 'session-state'), antigravity: '/none', claude: '/none' });
    const first = await timelines.steps(file, { timelineId: 0, revision: 0 }, false);
    fs.writeFileSync(file, copilotLines([['user.message', 1, { content: 'new' }]]));
    const answers = await Promise.all([1, 2, 3].map(() => timelines.steps(file, first!, false)));
    assert.deepEqual(answers.map(answer => answer?.steps.map(step => step.text)), [['new'], ['new'], ['new']]);
});

const QUESTION_CALL = { type: 'tool_use', id: 'q', name: 'AskUserQuestion', input: { questions: [{ question: 'Which branch?' }] } };

test('Claude Code: takes the state from the status file and the text from the transcript', async () => {
    const read = async (session: object, blocks: object[]) => {
        const home = makeFolder();
        writeClaudeSession(home, ID_A, session, [
            { type: 'user', message: { content: 'Tidy the <b>styles</b>' } },
            { type: 'assistant', message: { content: blocks } },
        ]);
        const { sessions, health } = await new ClaudeAttentionAdapter(home).read();
        assert.equal(health, 'ok');
        return [sessions[0].state, sessions[0].summary];
    };
    const bash = { type: 'tool_use', id: 'b', name: 'Bash', input: { command: 'git push' } };
    assert.deepEqual(await read({ status: 'busy' }, [bash]), ['running', '']);
    assert.deepEqual(await read({ status: 'waiting', waitingFor: 'permission prompt' }, [bash]), ['approval', 'Bash: git push']);
    assert.deepEqual(await read({ status: 'waiting', waitingFor: 'input needed' }, [QUESTION_CALL]), ['question', 'Which branch?']);
    assert.deepEqual(await read({ status: 'idle' }, [{ type: 'text', text: 'All tidy.' }]), ['review', 'All tidy.']);
    assert.deepEqual(await read({ status: 'idle', startedAt: Date.now() + 1000 }, [{ type: 'text', text: 'Old answer?' }]), ['idle', '']);
});

test('Claude Code: skips closed sessions and reports an unknown status', async () => {
    const home = makeFolder();
    writeClaudeSession(home, ID_A, { status: 'busy' }, [], DEAD_PID);
    assert.equal((await new ClaudeAttentionAdapter(home).read()).sessions.length, 0);
    fs.rmSync(writeClaudeSession(home, ID_B, {}, []));
    assert.deepEqual(await new ClaudeAttentionAdapter(home).read(), { health: 'ok', sessions: [] });
    writeClaudeSession(home, ID_B, { status: 'pondering' }, []);
    assert.equal((await new ClaudeAttentionAdapter(home).read()).health, 'unknown-format');
});

test('Live view: Claude Code steps leave out generated entries and count unreadable reasoning', async () => {
    const home = makeFolder();
    const file = writeClaudeSession(home, ID_A, { status: 'busy' }, [
        { type: 'user', message: { content: 'Go' } },
        { type: 'user', isMeta: true, message: { content: 'Stop hook feedback' } },
        { type: 'user', message: { content: '<command-name>/compact</command-name>' } },
        { type: 'assistant', message: { content: [{ type: 'thinking', thinking: 'Look first.' }, { type: 'thinking', thinking: '', signature: 'x' }] } },
        { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'b', name: 'Bash', input: { command: 'ls' } }] } },
        { type: 'attachment', attachment: { type: 'queued_command', prompt: 'Also the docs', origin: { kind: 'human' } } },
        { type: 'attachment', attachment: { type: 'queued_command', prompt: 'Report', origin: { kind: 'peer' }, isMeta: true } },
        { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'b', is_error: true, content: [{ type: 'text', text: 'denied' }] }] } },
    ]);
    const answer = await new LiveTimelines({ copilot: '/none', antigravity: '/none', claude: path.join(home, 'projects') }).steps(file, { timelineId: 0, revision: 0 }, false);
    assert.deepEqual(answer?.steps.map(({ kind, text, output }) => [kind, text, output]), [['user', 'Go', undefined], ['thinking', 'Look first.', undefined], ['tool', 'ls', 'denied'], ['user', 'Also the docs', undefined]]);
    assert.equal(answer?.encryptedReasoning, 1);
});

test('Claude: a session open in two terminals is one card, spoken for by the one that waits', async () => {
    const home = makeFolder();
    const input = { command: 'npm test' };
    const call = { type: 'assistant', message: { content: [{ type: 'tool_use', id: 't', name: 'Bash', input }] } };
    writeClaudeSession(home, ID_A, { status: 'waiting', waitingFor: 'permission prompt' }, [call]);
    writeClaudeSession(home, ID_A, { status: 'idle', statusUpdatedAt: Date.now() }, [call], process.ppid);
    const { sessions } = await new ClaudeAttentionAdapter(home).read();
    assert.deepEqual(sessions.map(({ liveStatus, pid, openCalls }) => ({ liveStatus, pid, openCalls })),
        [{ liveStatus: 'waiting', pid: process.pid, openCalls: [callFingerprint('Bash', input)] }]);
});

test('Claude: reads the open calls of a subagent that waits, from its own transcript', async () => {
    const home = makeFolder();
    const input = { command: 'npm test' };
    const file = writeClaudeSession(home, ID_A, { status: 'waiting', waitingFor: 'permission prompt' }, []);
    const folder = path.join(file.replace(/\.jsonl$/, ''), 'subagents');
    fs.mkdirSync(folder, { recursive: true });
    const agentFile = path.join(folder, 'agent-a1.jsonl');
    fs.writeFileSync(agentFile, `${JSON.stringify({ type: 'assistant', isSidechain: true, message: { content: [{ type: 'tool_use', id: 't', name: 'Bash', input }] } })}\n`);
    const adapter = new ClaudeAttentionAdapter(home, () => ['a1', 'gone']);
    const read = async () => (await adapter.read()).sessions[0].agentCalls;
    assert.deepEqual(await read(), { a1: [callFingerprint('Bash', input)] });
    fs.appendFileSync(agentFile, `${JSON.stringify({ type: 'user', isSidechain: true, message: { content: [{ type: 'tool_result', tool_use_id: 't' }] } })}\n`);
    assert.deepEqual(await read(), { a1: [] });
});

test('A finished turn keeps the whole message, and the one-line summary has no Markdown marks', () => {
    const text = '## Done\n\n**Two** *small* files changed in `src/a_b.ts`, see [the notes](https://example.com).\n\n```ts\nconst a = 2 * 3;\n```\nShall I push?';
    assert.deepEqual(lastMessage(text), { state: 'question', message: text, summary: 'Done Two small files changed in src/a_b.ts, see the notes. const a = 2 * 3; Shall I push?' });
    assert.match(lastMessage('x'.repeat(30_000)).message, /… cut$/);
});
