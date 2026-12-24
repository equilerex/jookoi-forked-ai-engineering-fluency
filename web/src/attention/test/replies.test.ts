import assert from 'node:assert/strict';
import { spawn } from 'child_process';
import * as fs from 'fs';
import * as http from 'http';
import { AddressInfo } from 'net';
import * as path from 'path';
import { PassThrough } from 'stream';
import test from 'node:test';
import { ClaudeHookSettings } from '../claudeHookSettings';
import { ClaudeReplies, MESSAGE_INTRO } from '../claudeReplies';
import { readRequestBody } from '../../localRequest';
import { callFingerprint } from '../text';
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
    return { output, request: replies.optionsFor(session('waiting'), true)!.requests.at(-1)! };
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
    replies.update([session('busy')], T0 + 500);
    replies.update([session('waiting')], T0 + 3000);
    assert.ok(replies.optionsFor(session('waiting'), true)?.requests.length);
    replies.update([session('busy')], T0 + 5000);
    assert.ok(replies.optionsFor(session('busy'), true)?.requests.length, 'one look between two prompts is not enough');
    replies.update([session('busy')], T0 + 10_000);
    assert.equal(await answered.output, undefined);
    const unseen = ask(replies, { tool_name: 'Bash', tool_input: {} });
    replies.update([session('busy')], T0 + 1000);
    assert.equal(await unseen.output, undefined);
});

test('Shows every open request, and answering one leaves the others alone', async () => {
    const replies = new ClaudeReplies();
    const first = ask(replies, { tool_name: 'Bash', tool_input: { command: 'npm test' } });
    const second = ask(replies, { tool_name: 'Bash', tool_input: { command: 'rm -rf build' } });
    const commands = () => replies.optionsFor(session('waiting'), true)?.requests.map(request => request.detail);
    assert.deepEqual(commands(), ['npm test', 'rm -rf build']);
    replies.update([session('waiting')], T0 + 1000);
    replies.answer(first.request.id, { choice: 'allow' });
    assert.ok(await first.output);
    replies.update([session('busy')], T0 + 3000);
    replies.update([session('waiting')], T0 + 5000);
    replies.update([session('busy')], T0 + 9000);
    assert.deepEqual(commands(), ['rm -rf build']);
    replies.answer(second.request.id, { choice: 'deny' });
    assert.ok(await second.output);
});

test('Lets go of a request as soon as its call has a result, while another prompt is open', async () => {
    const replies = new ClaudeReplies();
    const input = { command: 'npm test' };
    const { output } = ask(replies, { tool_name: 'Bash', tool_input: input });
    ask(replies, { tool_name: 'Bash', tool_input: { command: 'ls' } });
    replies.update([{ ...session('waiting'), openCalls: [callFingerprint('Bash', input)] }], T0 + 1000);
    replies.update([{ ...session('waiting'), openCalls: [] }], T0 + 3000);
    assert.equal(await output, undefined);
    assert.deepEqual(replies.optionsFor(session('waiting'), true)?.requests.map(request => request.detail), ['ls']);
});

test('Hides nothing of a tool that is not a shell', () => {
    const { request } = ask(new ClaudeReplies(), { tool_name: 'mcp__cms__post', tool_input: { command: 'create', description: 'Text to publish' } });
    assert.equal(request.detail, 'command: create\ndescription: Text to publish');
});

test('An opened menu does not end the wait for a message', async () => {
    const replies = new ClaudeReplies();
    const menu = { ...session('waiting'), state: 'maybe-waiting' as const };
    assert.equal(replies.optionsFor(menu, true), undefined);
    const message = replies.waitForMessage('s', ignoreClose);
    replies.update([session('idle')], T0);
    replies.update([menu], T0 + 2000);
    replies.update([session('idle')], T0 + 4000);
    assert.equal(replies.optionsFor(session('idle'), true)?.message, 'now');
    replies.send('s', 'Hi');
    assert.match(String(await message), /Hi$/);
});

test('A message for an interrupted turn stays visible and is not sent later', async () => {
    const replies = new ClaudeReplies();
    replies.send('s', 'Also the docs');
    replies.update([session('idle')], T0);
    assert.equal(replies.optionsFor(session('idle'), true)?.queuedMessage, 'Also the docs');
    replies.update([session('idle')], T0 + 7000);
    const { queuedMessage, undeliveredMessage } = replies.optionsFor(session('idle'), true)!;
    assert.deepEqual([queuedMessage, undeliveredMessage], [undefined, 'Also the docs']);
    let received: string | undefined;
    void replies.waitForMessage('s', ignoreClose).then(message => { received = message; });
    await new Promise(setImmediate);
    assert.equal(received, undefined);
    assert.ok(replies.discardMessage('s', 'undelivered'));
    assert.equal(replies.optionsFor(session('idle'), true)?.undeliveredMessage, undefined);
    replies.send('gone', 'x');
    replies.update([], T0);
    replies.update([], T0 + 61_000);
    assert.equal(replies.optionsFor({ ...session('idle'), sessionId: 'gone' }, true), undefined);
});

test('A subagent request is judged by the transcript of that subagent only', async () => {
    const replies = new ClaudeReplies();
    const input = { command: 'npm test' };
    const call = callFingerprint('Bash', input);
    const first = ask(replies, { tool_name: 'Bash', tool_input: input, agent_id: 'a1' });
    ask(replies, { tool_name: 'Bash', tool_input: input, agent_id: 'a2' });
    assert.deepEqual(replies.waitingAgents('s'), ['a1', 'a2']);
    const look = (openCalls: string[], agentCalls: Record<string, string[]>, at: number) => replies.update([{ ...session('waiting'), openCalls, agentCalls }], T0 + at);
    look([call], { a1: [call], a2: [call] }, 1000);
    look([], { a1: [call], a2: [call] }, 3000);
    assert.deepEqual(replies.waitingAgents('s'), ['a1', 'a2'], 'the same call of the main session says nothing');
    look([], { a1: [], a2: [call] }, 5000);
    assert.equal(await first.output, undefined);
    assert.deepEqual(replies.waitingAgents('s'), ['a2']);
    ask(replies, { tool_name: 'Bash', tool_input: input, agent_id: '../../x' });
    assert.deepEqual(replies.waitingAgents('s'), ['a2'], 'an id that is not a plain name is not used as a file name');
});

test('Only a working session counts as unattended after a second', () => {
    const isOpen = (looks: Array<[SessionSnapshot | undefined, number]>) => {
        const replies = new ClaudeReplies();
        ask(replies, { tool_name: 'Bash', tool_input: {} });
        looks.forEach(([shown, at]) => replies.update(shown ? [shown] : [], T0 + at));
        return Boolean(replies.optionsFor(session('waiting'), true)?.requests.length);
    };
    const menu = { ...session('waiting'), state: 'maybe-waiting' as const };
    assert.equal(isOpen([[session('busy'), 1000]]), false);
    assert.equal(isOpen([[menu, 1000], [menu, 60_000], [session('waiting'), 62_000]]), true);
    assert.equal(isOpen([[undefined, 1000], [undefined, 5000], [session('waiting'), 7000]]), true);
    assert.equal(isOpen([[undefined, 1000], [undefined, 12_000]]), false);
});

test('An earlier idle moment does not make a new message count as not sent', async () => {
    const replies = new ClaudeReplies();
    replies.send('s', 'One');
    replies.update([session('idle')], T0);
    assert.match(String(await replies.waitForMessage('s', ignoreClose)), /One$/);
    replies.send('s', 'Two');
    replies.update([session('idle')], T0 + 60_000);
    assert.equal(replies.optionsFor(session('idle'), true)?.queuedMessage, 'Two');
});

test('A new message leaves the one that was not sent alone, until that is sent again', () => {
    const replies = new ClaudeReplies();
    replies.send('s', 'Old');
    replies.update([session('idle')], T0);
    replies.update([session('idle')], T0 + 7000);
    replies.send('s', 'New');
    const texts = () => {
        const options = replies.optionsFor(session('busy'), true);
        return [options?.queuedMessage, options?.undeliveredMessage];
    };
    assert.deepEqual(texts(), ['New', 'Old']);
    assert.ok(replies.discardMessage('s', 'queued'));
    assert.equal(replies.discardMessage('s', 'queued'), false, 'nothing left to cancel');
    assert.deepEqual(texts(), [undefined, 'Old']);
    assert.ok(replies.resend('s'));
    assert.equal(replies.resend('s'), false);
    assert.deepEqual(texts(), ['Old', undefined]);
});

test('Text in a request survives being cut anywhere on the way', async () => {
    const req = new PassThrough();
    const body = readRequestBody(req as unknown as http.IncomingMessage);
    for (const byte of Buffer.from('Plan: ööd 🚀')) { req.write(Buffer.from([byte])); }
    req.end();
    assert.equal(await body, 'Plan: ööd 🚀');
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
