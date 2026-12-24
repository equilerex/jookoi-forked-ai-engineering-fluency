import assert from 'node:assert/strict';
import { spawn } from 'child_process';
import * as fs from 'fs';
import * as http from 'http';
import { AddressInfo } from 'net';
import * as path from 'path';
import test from 'node:test';
import { ClaudeHookSettings } from '../claudeHookSettings';
import { ClaudeReplies, MESSAGE_INTRO } from '../claudeReplies';
import { claudeUserText } from '../timeline';
import { SessionSnapshot } from '../types';
import { makeFolder } from './fixtures';

const T0 = 1_800_000_000_000;
const QUESTION = { question: 'Which colour?', options: [{ label: 'Red' }, { label: 'Blue' }] };
const RULE = { type: 'addRules', behavior: 'allow', destination: 'localSettings', rules: [{ toolName: 'Bash', ruleContent: 'npm test' }] };
const session = (liveStatus: SessionSnapshot['liveStatus']): SessionSnapshot =>
    ({ tool: 'claude', toolName: 'Claude Code', sessionId: 's', folder: '', title: '', state: 'idle', summary: '', waitingSince: T0, liveStatus });
const ignoreClose = (): void => undefined;

function ask(replies: ClaudeReplies, payload: object, now = T0) {
    const output = replies.ask({ session_id: 's', ...payload }, now, ignoreClose);
    return { output, request: replies.optionsFor(session('waiting'), true)!.request! };
}

test('Answers a question with an option or own words, and keeps the original questions', async () => {
    const replies = new ClaudeReplies();
    const { output, request } = ask(replies, { tool_name: 'AskUserQuestion', tool_input: { questions: [QUESTION] } });
    assert.equal(request.kind, 'question');
    assert.throws(() => replies.answer(request.id, { choice: 'answer', answers: {} }), TypeError);
    assert.throws(() => replies.answer(request.id, { choice: 'always', answers: { 'Which colour?': ' ' } }), TypeError);
    assert.ok(replies.answer(request.id, { choice: 'answer', answers: { 'Which colour?': 'Green', other: 'x' } }));
    assert.deepEqual(await output, { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow', updatedInput: { questions: [QUESTION], answers: { 'Which colour?': 'Green' } } } } });
    assert.equal(replies.answer(request.id, { choice: 'deny' }), false);
});

test('Shows the whole command, and saves a rule only when asked to', async () => {
    const decide = async (choice: 'allow' | 'always' | 'deny', message?: string) => {
        const replies = new ClaudeReplies();
        const suggestions = [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }, RULE];
        const { output, request } = ask(replies, { tool_name: 'Bash', tool_input: { command: 'npm test && rm -rf x', description: 'Run tests' }, permission_suggestions: suggestions });
        assert.equal(request.detail, 'npm test && rm -rf x');
        assert.deepEqual(request.alwaysAllow, ['Bash(npm test)']);
        replies.answer(request.id, { choice, message });
        return (await output as any).hookSpecificOutput.decision;
    };
    assert.deepEqual(await decide('allow'), { behavior: 'allow' });
    assert.deepEqual(await decide('always'), { behavior: 'allow', updatedPermissions: [RULE] });
    assert.match((await decide('deny', 'Use pnpm')).message, /The user declined.*Use pnpm$/);
});

test('Offers "always allow" only when there is a rule to save', () => {
    const replies = new ClaudeReplies();
    const { request } = ask(replies, { tool_name: 'Edit', tool_input: { file_path: '/a' }, permission_suggestions: [{ type: 'setMode', mode: 'acceptEdits' }] });
    assert.equal(request.alwaysAllow, undefined);
    assert.throws(() => replies.answer(request.id, { choice: 'always' }), TypeError);
});

test('Lets go of a request that was answered in the session, or never shown there', async () => {
    const replies = new ClaudeReplies();
    const answered = ask(replies, { tool_name: 'Bash', tool_input: {} });
    replies.update([session('busy')], T0 + 1000);
    replies.update([session('waiting')], T0 + 3000);
    assert.ok(replies.optionsFor(session('waiting'), true)?.request);
    replies.update([session('busy')], T0 + 5000);
    assert.equal(await answered.output, undefined);
    const unseen = ask(replies, { tool_name: 'Bash', tool_input: {} });
    replies.update([session('busy')], T0 + 11_000);
    assert.equal(await unseen.output, undefined);
});

test('A message wakes a finished session, or waits for the end of the turn', async () => {
    const replies = new ClaudeReplies();
    assert.equal(replies.optionsFor(session('idle'), true), undefined);
    assert.equal(replies.optionsFor(session('busy'), false), undefined);
    assert.equal(replies.optionsFor(session('busy'), true)?.message, 'after-turn');
    replies.send('s', 'First');
    replies.send('s', 'Second');
    assert.equal(replies.optionsFor(session('busy'), true)?.queuedMessage, 'First\n\nSecond');
    assert.equal(await replies.waitForMessage('s', ignoreClose), `${MESSAGE_INTRO}\n\nFirst\n\nSecond`);
    const next = replies.waitForMessage('s', ignoreClose);
    assert.equal(replies.optionsFor(session('idle'), true)?.message, 'now');
    replies.send('s', 'Third');
    assert.equal(await next, `${MESSAGE_INTRO}\n\nThird`);
});

test('Stops waiting for a message when the session goes on, is replaced or closes', async () => {
    const replies = new ClaudeReplies();
    const goesOn = replies.waitForMessage('s', ignoreClose);
    replies.update([session('busy')], T0);
    replies.update([session('idle')], T0 + 2000);
    assert.equal(replies.optionsFor(session('idle'), true)?.message, 'now');
    replies.update([session('busy')], T0 + 4000);
    assert.equal(await goesOn, undefined);
    const replaced = replies.waitForMessage('s', ignoreClose);
    const closes = replies.waitForMessage('s', ignoreClose);
    assert.equal(await replaced, undefined);
    replies.update([], T0);
    replies.update([], T0 + 61_000);
    assert.equal(await closes, undefined);
});

test('The live view shows a message from the feed as the person wrote it', () => {
    const content = `<task-notification>\n<summary>Stop hook feedback</summary>\n</task-notification>\n<system-reminder>\nStop hook blocking error from command "Stop": ${MESSAGE_INTRO}\n\nAlso the docs\n</system-reminder>`;
    assert.equal(claudeUserText({ type: 'user', message: { content }, origin: { kind: 'task-notification' } }), 'Also the docs');
    assert.equal(claudeUserText({ type: 'user', message: { content: '<task-notification>x</task-notification>' }, origin: { kind: 'task-notification' } }), '');
});

test('Hook settings: adds only its own hooks, keeps the rest, and removes them again', () => {
    const file = path.join(makeFolder(), 'settings.json');
    const settings = new ClaudeHookSettings(file, '/feed/claude-message-hook.js');
    const own = { model: 'opus', hooks: { Stop: [{ hooks: [{ type: 'command', command: 'say done' }] }], PreToolUse: [] } };
    fs.writeFileSync(file, JSON.stringify(own));
    assert.equal(settings.isConnected('http://localhost:1'), false);
    settings.connect('http://localhost:1');
    settings.connect('http://localhost:2');
    const { hooks, model } = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.deepEqual([model, hooks.Stop.length, hooks.PermissionRequest.length, hooks.Stop[0]], ['opus', 2, 1, own.hooks.Stop[0]]);
    assert.deepEqual([settings.isConnected('http://localhost:1'), settings.isConnected('http://localhost:2')], [false, true]);
    settings.disconnect();
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), own);

    fs.writeFileSync(file, '{ broken');
    assert.throws(() => settings.connect('http://localhost:1'));
    assert.equal(fs.readFileSync(file, 'utf8'), '{ broken');
});

test('The message hook finds a restarted server, passes the message on and stays quiet otherwise', async () => {
    let calls = 0;
    const server = http.createServer((req, res) => {
        calls += 1;
        req.resume();
        res.writeHead(200).flushHeaders();
        if (calls === 1) { setTimeout(() => res.destroy(), 50); } else { res.end(calls === 2 ? 'Töö' : ''); }
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const script = path.join(__dirname, '..', 'attention', 'claude-message-hook.js');
    const run = () => new Promise<[number | null, string]>(resolve => {
        const hook = spawn(process.execPath, [script, `http://127.0.0.1:${(server.address() as AddressInfo).port}/`]);
        let output = '';
        hook.stderr.on('data', chunk => { output += chunk; });
        hook.on('close', code => resolve([code, output]));
        hook.stdin.end('{"session_id":"s"}');
    });
    try {
        assert.deepEqual(await run(), [2, 'Töö']);
        assert.deepEqual(await run(), [0, '']);
    } finally {
        server.close();
    }
});
