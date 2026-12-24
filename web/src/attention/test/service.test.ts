import assert from 'node:assert/strict';
import * as crypto from 'crypto';
import * as http from 'http';
import { AddressInfo } from 'net';
import test from 'node:test';
import { createAttentionRoutes } from '../attentionRoutes';
import { AttentionService, FeedEvent } from '../attentionService';
import { LocalState } from '../localState';
import { isLocalRequest } from '../../localRequest';
import { AdapterResult, SessionSnapshot } from '../types';
import { isPushEndpoint, WebPush } from '../webPush';
import { makeFolder } from './fixtures';

const T0 = 1_800_000_000_000;
const ENDPOINT = 'https://fcm.googleapis.com/fcm/send/abc';

const session = (sessionId: string, state: SessionSnapshot['state'], waitingSince = T0 - 10_000): SessionSnapshot =>
    ({ tool: 'copilot', toolName: 'Copilot', sessionId, folder: `D:\\repos\\${sessionId}`, title: sessionId, state, summary: `secret ${sessionId}`, waitingSince });

function setup(config: object = {}) {
    const storage = new LocalState(makeFolder());
    storage.write('config.json', config);
    const requests: Array<{ url: string; init: RequestInit }> = [];
    let status = 201;
    const push = new WebPush(storage, (async (url: string, init: RequestInit) => {
        requests.push({ url, init });
        return new Response(null, { status });
    }) as unknown as typeof fetch);
    let result: AdapterResult = { health: 'ok', sessions: [] };
    const service = new AttentionService({ storage, push, adapters: [{ tool: 'copilot', toolName: 'Copilot', read: async () => result }] });
    return {
        service, push, requests, storage,
        setSessions: (...sessions: SessionSnapshot[]) => { result = { health: 'ok', sessions }; },
        setFailure: () => { result = { health: 'unreadable', sessions: [] }; },
        setPushStatus: (value: number) => { status = value; },
    };
}

test('A blocked session alerts once, and again when it asks something new', async () => {
    const { service, setSessions } = setup();
    await service.check(T0);
    setSessions(session('shop', 'approval'));
    await service.check(T0 + 2000);
    const { alerts } = service.claim('page');
    assert.deepEqual(alerts.map(alert => [alert.title, alert.body, alert.sticky]), [['Copilot needs approval · shop', 'secret shop', true]]);
    await service.check(T0 + 4000);
    assert.equal(service.claim('page').alerts.length, 0);
    setSessions(session('shop', 'approval', T0 + 1000));
    await service.check(T0 + 6000);
    assert.equal(service.claim('page').alerts.length, 1);
});

test('A request that is approved automatically never alerts', async () => {
    const { service, setSessions } = setup();
    await service.check(T0);
    setSessions(session('shop', 'approval', T0 + 1900));
    await service.check(T0 + 2000);
    setSessions(session('shop', 'running'));
    await service.check(T0 + 4000);
    assert.equal(service.claim('page').alerts.length, 0);
});

test('Several waiting sessions at start become one alert, old finished work none', async () => {
    const { service, setSessions } = setup();
    setSessions(session('a', 'approval'), session('b', 'question'), session('c', 'review'));
    await service.check(T0);
    assert.deepEqual(service.claim('page').alerts.map(alert => alert.title), ['2 sessions are waiting for you']);
});

test('Finished sessions are grouped to one alert per five minutes', async () => {
    const { service, setSessions } = setup();
    await service.check(T0);
    setSessions(session('a', 'review'));
    await service.check(T0 + 2000);
    assert.equal(service.claim('page').alerts[0].title, 'Copilot finished · a');
    setSessions(session('a', 'review'), session('b', 'review'), session('c', 'review'));
    await service.check(T0 + 4000);
    assert.equal(service.claim('page').alerts.length, 0);
    await service.check(T0 + 303_000);
    assert.equal(service.claim('page').alerts[0].title, '2 sessions finished');
});

test('Push is sent only when no page showed the alert, is empty, and is retried', async () => {
    const { service, push, requests, setSessions, setPushStatus } = setup();
    push.subscribe(ENDPOINT);
    await service.check(T0);
    setSessions(session('shop', 'question'));
    await service.check(T0 + 2000);
    await service.check(T0 + 4000);
    assert.equal(requests.length, 0);
    await service.check(T0 + 6000);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].init.body, undefined);
    assert.doesNotMatch(JSON.stringify(requests[0]), /shop|secret/);
    await service.check(T0 + 8000);
    assert.equal(requests.length, 1);
    assert.equal(service.claim('push').alerts.length, 1);
    await service.check(T0 + 120_000);
    assert.equal(requests.length, 1);
    setPushStatus(410);
    await push.wakeBrowsers(T0);
    assert.equal(push.subscriptionCount, 0);
});

test('Push is not sent when a page showed the alert or push is off', async () => {
    for (const config of [{}, { push: false }]) {
        const { service, push, requests, setSessions } = setup(config);
        push.subscribe(ENDPOINT);
        await service.check(T0);
        setSessions(session('shop', 'question'));
        await service.check(T0 + 2000);
        if (!('push' in config)) { service.claim('page'); }
        await service.check(T0 + 10_000);
        assert.equal(requests.length, 0);
    }
});

test('The push token is signed for the push service', async () => {
    const { push, requests } = setup();
    push.subscribe(ENDPOINT);
    await push.wakeBrowsers(T0);
    const [, token, key] = /^vapid t=(.+), k=(.+)$/.exec((requests[0].init.headers as Record<string, string>).Authorization)!;
    const [header, claims, signature] = token.split('.');
    const raw = Buffer.from(key, 'base64url');
    const publicKey = crypto.createPublicKey({ format: 'jwk', key: { kty: 'EC', crv: 'P-256', x: raw.subarray(1, 33).toString('base64url'), y: raw.subarray(33).toString('base64url') } });
    assert.ok(crypto.verify('sha256', Buffer.from(`${header}.${claims}`), { key: publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(signature, 'base64url')));
    assert.equal(JSON.parse(Buffer.from(claims, 'base64url').toString()).aud, 'https://fcm.googleapis.com');
});

test('Snooze hides a session and alerts again later, done lasts until it asks something new', async () => {
    const { service, setSessions } = setup();
    await service.check(T0);
    setSessions(session('shop', 'approval'));
    await service.check(T0 + 2000);
    service.claim('page');
    service.mark('copilot:shop', 'snoozed', T0 + 3000);
    await service.check(T0 + 4000);
    assert.equal(service.state(T0 + 4000).cards[0].mark, 'snoozed');
    await service.check(T0 + 16 * 60_000);
    assert.equal(service.claim('page').alerts.length, 1);
    service.mark('copilot:shop', 'done', T0 + 17 * 60_000);
    await service.check(T0 + 60 * 60_000);
    assert.equal(service.claim('page').alerts.length, 0);
    setSessions(session('shop', 'approval', T0 + 60 * 60_000));
    await service.check(T0 + 61 * 60_000);
    assert.equal(service.claim('page').alerts.length, 1);
});

test('A short read failure neither hides a session nor alerts twice, a long one is reported', async () => {
    const { service, setSessions, setFailure } = setup();
    await service.check(T0);
    setSessions(session('shop', 'approval'));
    await service.check(T0 + 2000);
    service.claim('page');
    setFailure();
    await service.check(T0 + 4000);
    assert.equal(service.state().cards.length, 1);
    assert.equal(service.state().tools[0].health, 'ok');
    for (let second = 6; second <= 14; second += 2) { await service.check(T0 + second * 1000); }
    assert.equal(service.state().tools[0].health, 'unreadable');
    assert.equal(service.claim('page').alerts.length, 0);
});

test('Undo stays quiet, and marking one session does not swallow the alert of another', async () => {
    const { service, setSessions } = setup();
    const events: FeedEvent[] = [];
    await service.check(T0);
    service.listen(event => events.push(event));
    setSessions(session('a', 'approval'), session('b', 'approval', T0 + 1000));
    await service.check(T0 + 2000);
    service.claim('page');
    service.mark('copilot:a', 'done', T0 + 2100);
    service.mark('copilot:a', 'none', T0 + 2200);
    assert.equal(service.claim('page').alerts.length, 0);
    events.length = 0;
    service.mark('copilot:a', 'done', T0 + 3000);
    assert.ok(events.includes('alert'));
    assert.deepEqual(service.claim('page').alerts.map(alert => alert.tag), ['copilot:b']);
});

test('An alert that could not be shown is offered again, but not forever', async () => {
    const { service, setSessions } = setup({ push: false });
    await service.check(T0);
    setSessions(session('shop', 'approval'));
    await service.check(T0 + 2000);
    let offers = 0;
    service.listen(event => { if (event === 'alert') { offers += 1; } });
    for (let round = 1; round <= 10; round++) {
        service.release(service.claim('page').alerts.map(alert => alert.tag));
        await service.check(T0 + 2000 + round * 2000);
    }
    assert.equal(offers, 6);
});

test('An unreachable push service does not hold up the checks', async () => {
    const storage = new LocalState(makeFolder());
    const push = new WebPush(storage, (() => new Promise(() => undefined)) as unknown as typeof fetch);
    push.subscribe(ENDPOINT);
    const service = new AttentionService({ storage, push, adapters: [{ tool: 'copilot', toolName: 'Copilot', read: async () => ({ health: 'ok', sessions: [session('a', 'approval')] }) }] });
    await service.check(T0);
    const finished = await Promise.race([service.check(T0 + 4000).then(() => true), new Promise(resolve => setTimeout(() => resolve(false), 500))]);
    assert.equal(finished, true);
});

test('Only this machine counts as local', () => {
    const request = (remoteAddress: string, host: string) => ({ socket: { remoteAddress }, headers: { host } }) as unknown as http.IncomingMessage;
    assert.ok(isLocalRequest(request('127.0.0.1', 'localhost:3333')));
    assert.equal(isLocalRequest(request('192.168.1.9', '192.168.1.5:3333')), false);
});

test('preview: false keeps session text out of notifications', async () => {
    const { service, setSessions } = setup({ preview: false });
    await service.check(T0);
    setSessions(session('shop', 'approval'));
    await service.check(T0 + 2000);
    assert.equal(service.claim('page').alerts[0].body, '');
});

test('Only known push services are accepted', () => {
    assert.ok(isPushEndpoint(ENDPOINT));
    for (const endpoint of ['http://fcm.googleapis.com/x', 'https://example.com/x', 'https://fcm.googleapis.com.example.com/x', 'https://localhost/x', 'https://fcm.googleapis.com:8443/x', 'nonsense', 5]) {
        assert.equal(isPushEndpoint(endpoint), false, String(endpoint));
    }
});

test('Routes refuse other sites and other host names', async () => {
    const { service, storage } = setup();
    const handle = createAttentionRoutes(service);
    const server = http.createServer(async (req, res) => {
        if (!await handle(req, res, new URL(req.url ?? '/', 'http://localhost'))) { res.writeHead(404).end(); }
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    const ask = (path: string, method: string, headers: http.OutgoingHttpHeaders, body?: string): Promise<number> => new Promise((resolve, reject) => {
        const request = http.request({ port, host: '127.0.0.1', path, method, headers }, response => {
            response.resume();
            resolve(response.statusCode ?? 0);
        });
        request.on('error', reject);
        request.end(body);
    });
    const json = { 'Content-Type': 'application/json' };
    try {
        assert.equal(await ask('/api/attention/state', 'GET', {}), 200);
        assert.equal(await ask('/api/attention/server', 'GET', {}), 200);
        assert.equal(await ask('/api/attention/state', 'GET', { Host: 'attacker.example' }), 403);
        assert.equal(await ask('/api/attention/alerts/claim', 'POST', json, '{}'), 200);
        assert.equal(await ask('/api/attention/alerts/claim', 'POST', { ...json, Origin: 'https://attacker.example' }, '{}'), 403);
        assert.equal(await ask('/api/attention/alerts/claim', 'POST', { 'Content-Type': 'text/plain' }, '{}'), 415);
        assert.equal(await ask('/api/attention/subscription', 'POST', json, '{"endpoint":"https://attacker.example/x"}'), 400);
        assert.equal(await ask('/api/attention/mark', 'POST', json, 'not json'), 400);
        assert.equal(await ask('/api/attention/mark', 'POST', json, '{"key":"x","mark":"done"}'), 404);
        assert.equal(await ask('/api/attention/answer', 'POST', json, '{"id":"x","choice":"allow"}'), 403);
        const click = { ...json, 'Sec-Fetch-Site': 'same-origin' };
        assert.equal(await ask('/api/attention/answer', 'POST', click, '{"id":"x","choice":"allow"}'), 409);
        assert.equal(await ask('/api/attention/message', 'POST', click, '{"key":"x","text":"hi"}'), 409);
        assert.equal(await ask('/api/attention/message/resend', 'POST', click, '{"key":"x"}'), 409);
        assert.equal(await ask('/api/attention/message/discard', 'POST', click, '{"key":"x","which":"queued"}'), 409);
        assert.equal(await ask('/api/attention/message/discard', 'POST', click, '{"key":"x"}'), 400);
        assert.equal(await ask('/api/attention/focus', 'POST', click, '{"key":"x"}'), 404);
        assert.equal(await ask('/api/attention/steps?file=/etc/passwd', 'GET', {}), 404);
        assert.equal(await ask('/details', 'GET', {}), 404);
    } finally {
        server.close();
    }
    assert.ok(storage.folder);
});
