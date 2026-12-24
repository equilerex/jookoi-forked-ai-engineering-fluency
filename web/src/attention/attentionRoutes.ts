import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import { LocalPathError } from '../localPathOpener';
import { assertLocalHost, assertLocalJsonPost, assertLoopback, readRequestBody } from '../localRequest';
import { VSCODE_DARK_VARS, VSCODE_LIGHT_VARS } from '../themeVars';
import { MESSAGE_PATH, PERMISSION_PATH } from './claudeHookSettings';
import { AttentionService, FeedEvent, FeedState } from './attentionService';
import { LiveTimelines } from './liveTimelines';
import { isPushEndpoint } from './webPush';

const MAX_BODY_BYTES = 32 * 1024;
/** A hook call carries the whole tool input, for example a file that is about to be written. */
const MAX_HOOK_BODY_BYTES = 10 * 1024 * 1024;
const KEEP_ALIVE_MS = 25_000;
const CLIENT_FILES: Record<string, string> = {
    '/sw.js': 'sw.js',
    '/attention/shell.js': 'shell.js',
    '/attention/shell.css': 'shell.css',
    '/attention/stream-worker.js': 'stream-worker.js',
    '/attention/feed.js': 'feed.js',
    '/attention/live.js': 'live.js',
    '/attention/shared.js': 'shared.js',
    '/attention/markdown.js': 'markdown.js',
    '/attention/reply.js': 'reply.js',
    '/attention/pages.css': 'pages.css',
};

function sendJson(res: http.ServerResponse, status: number, value: unknown): void {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(value));
}

async function sendClientFile(res: http.ServerResponse, name: string): Promise<void> {
    const content = await fs.promises.readFile(path.join(__dirname, 'attention', name), 'utf8');
    const isPage = name.endsWith('.html');
    const type = isPage ? 'text/html' : name.endsWith('.css') ? 'text/css' : 'text/javascript';
    res.writeHead(200, {
        'Content-Type': `${type}; charset=utf-8`,
        'Cache-Control': 'no-cache',
        ...(isPage ? { 'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'self'" } : {}),
    });
    res.end(isPage ? content.replace('/* theme variables */', `${VSCODE_DARK_VARS}${VSCODE_LIGHT_VARS}`) : content);
}

function streamEvents(req: http.IncomingMessage, res: http.ServerResponse, service: AttentionService): void {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
    const stopListening = service.listen((event: FeedEvent, state: FeedState) => {
        res.write(`event: ${event}\ndata: ${JSON.stringify(state)}\n\n`);
    });
    const keepAlive = setInterval(() => res.write(': still here\n\n'), KEEP_ALIVE_MS);
    keepAlive.unref();
    req.on('close', () => {
        clearInterval(keepAlive);
        stopListening();
    });
}

type Body = Record<string, unknown>;
type Action = (service: AttentionService, body: Body) => unknown;

const POST_ACTIONS: Record<string, Action | undefined> = {
    '/api/attention/mark': (service, { key, mark }) => {
        if (typeof key !== 'string' || (mark !== 'done' && mark !== 'snoozed' && mark !== 'none')) {
            throw new LocalPathError(400, 'key and mark ("done", "snoozed" or "none") are required');
        }
        if (!service.mark(key, mark)) { throw new LocalPathError(404, 'This session is no longer listed'); }
        return { ok: true };
    },
    '/api/attention/alerts/claim': (service, { via }) => service.claim(via === 'push' ? 'push' : 'page'),
    '/api/attention/alerts/release': (service, { tags }) => {
        service.release(Array.isArray(tags) ? tags.map(String) : []);
        return { ok: true };
    },
    '/api/attention/subscription': (service, { endpoint }) => {
        if (!isPushEndpoint(endpoint)) { throw new LocalPathError(400, 'Unknown push service'); }
        service.subscribe(endpoint);
        return { ok: true };
    },
    '/api/attention/test': async (service, { via }) => {
        await service.test(via === 'push' ? 'push' : 'page');
        return service.state().delivery;
    },
};

/** Actions that steer an agent. They also need the browser's own mark of a click on this page. */
const STEERING_ACTIONS: Record<string, Action | undefined> = {
    '/api/attention/claude-replies': (service, { on }) => {
        try {
            service.setClaudeReplies(on === true);
        } catch (error) {
            throw new LocalPathError(409, `The Claude Code settings could not be changed: ${(error as Error).message}`);
        }
        return { ok: true };
    },
    '/api/attention/answer': (service, { id, choice, answers, message }) => {
        if (choice !== 'answer' && choice !== 'allow' && choice !== 'always' && choice !== 'deny') { throw new LocalPathError(400, 'Unknown choice'); }
        let wasOpen: boolean;
        try {
            wasOpen = service.answer(String(id), { choice, answers: answers as Record<string, string> | undefined, message: typeof message === 'string' ? message : undefined });
        } catch (error) {
            throw error instanceof TypeError ? new LocalPathError(400, error.message) : error;
        }
        if (!wasOpen) { throw new LocalPathError(409, 'This was already answered in the session'); }
        return { ok: true };
    },
    '/api/attention/message': (service, { key, text }) => {
        if (typeof text !== 'string' || !text.trim()) { throw new LocalPathError(400, 'The message is empty'); }
        if (!service.sendMessage(String(key), text)) { throw new LocalPathError(409, 'This session cannot take a message right now'); }
        return { ok: true };
    },
    '/api/attention/message/resend': (service, { key }) => {
        if (!service.resendMessage(String(key))) { throw new LocalPathError(409, 'This session cannot take a message right now'); }
        return { ok: true };
    },
    '/api/attention/message/discard': (service, { key, which }) => {
        if (which !== 'queued' && which !== 'undelivered') { throw new LocalPathError(400, 'which must be "queued" or "undelivered"'); }
        if (!service.discardMessage(String(key), which)) { throw new LocalPathError(409, 'Too late to cancel. The message is no longer waiting and was probably sent already.'); }
        return { ok: true };
    },
    '/api/attention/focus': async (service, { key }) => {
        let wasFound: boolean;
        try {
            wasFound = await service.focus(String(key));
        } catch (error) {
            throw new LocalPathError(409, (error as Error).message);
        }
        if (!wasFound) { throw new LocalPathError(404, 'The window of this session is not known'); }
        return { ok: true };
    },
};

type HookHandler = (service: AttentionService, body: Body, res: http.ServerResponse) => Promise<void>;

/** Calls from Claude Code. Each stays open until there is an answer, and an empty one means "carry on without me". */
const HOOKS: Record<string, HookHandler | undefined> = {
    [PERMISSION_PATH]: async (service, body, res) => {
        const output = await service.askFromClaude(body, cancel => res.on('close', cancel));
        if (output) { sendJson(res, 200, output); } else { res.writeHead(204).end(); }
    },
    [MESSAGE_PATH]: async (service, body, res) => {
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' }).flushHeaders();
        res.end(await service.replies.waitForMessage(String(body.session_id), cancel => res.on('close', cancel)));
    },
};

/** Handles everything under the attention feature. Resolves to false when the request is not for it. */
export function createAttentionRoutes(service: AttentionService, timelines = new LiveTimelines()): (req: http.IncomingMessage, res: http.ServerResponse, url: URL) => Promise<boolean> {
    const handleGet = async (req: http.IncomingMessage, res: http.ServerResponse, { pathname, searchParams }: URL): Promise<boolean> => {
        const isEmbedded = searchParams.get('embed') === '1';
        if (CLIENT_FILES[pathname]) {
            await sendClientFile(res, CLIENT_FILES[pathname]);
        } else if (pathname === '/attention' && isEmbedded) {
            await sendClientFile(res, 'feed.html');
        } else if (pathname === '/session' && isEmbedded && searchParams.get('view') === 'live') {
            await sendClientFile(res, 'live.html');
        } else if (pathname === '/attention' && req.headers.host?.startsWith('127.0.0.1')) {
            // Notification permission belongs to one address, so everything uses localhost.
            res.writeHead(302, { Location: `http://${req.headers.host.replace('127.0.0.1', 'localhost')}/attention` });
            res.end();
        } else if (pathname === '/api/attention/state') {
            sendJson(res, 200, service.state());
        } else if (pathname === '/api/attention/server') {
            // setup.js asks this, to wait for the start and to stop the right process.
            await service.whenChecked();
            sendJson(res, 200, { pid: process.pid });
        } else if (pathname === '/api/attention/events') {
            streamEvents(req, res, service);
        } else if (pathname === '/api/attention/push-key') {
            const { pushEnabled } = service.state().delivery;
            sendJson(res, 200, { publicKey: pushEnabled ? service.push.publicKey : null });
        } else if (pathname === '/api/attention/steps') {
            const steps = await timelines.steps(searchParams.get('file') ?? '', {
                timelineId: Number(searchParams.get('timeline')),
                revision: Number(searchParams.get('since')),
            }, searchParams.get('all') === '1');
            if (!steps) { throw new LocalPathError(404, 'Live view is available for Copilot CLI, Antigravity CLI and Claude Code sessions'); }
            sendJson(res, 200, steps);
        } else {
            return false;
        }
        return true;
    };

    const isOurs = ({ pathname, searchParams }: URL): boolean =>
        pathname === '/sw.js' || pathname === '/attention' || pathname.startsWith('/attention/') || pathname.startsWith('/api/attention/')
        || (pathname === '/session' && searchParams.get('view') === 'live');

    return async (req, res, url) => {
        if (!isOurs(url)) { return false; }
        try {
            assertLoopback(req);
            assertLocalHost(req);
            if (req.method === 'GET') { return await handleGet(req, res, url); }
            const steer = STEERING_ACTIONS[url.pathname];
            const hook = HOOKS[url.pathname];
            const action = steer ?? POST_ACTIONS[url.pathname];
            if (req.method !== 'POST' || !(hook || action)) { throw new LocalPathError(405, 'Not supported'); }
            assertLocalJsonPost(req);
            if (steer && req.headers['sec-fetch-site'] !== 'same-origin') { throw new LocalPathError(403, 'Only the feed page can do this'); }
            let body: unknown;
            try {
                body = JSON.parse(await readRequestBody(req, hook ? MAX_HOOK_BODY_BYTES : MAX_BODY_BYTES) || '{}');
            } catch (error) {
                throw error instanceof LocalPathError ? error : new LocalPathError(400, 'Request body must be JSON');
            }
            if (hook) { await hook(service, (body ?? {}) as Body, res); }
            if (action) { sendJson(res, 200, await action(service, (body ?? {}) as Body)); }
        } catch (error) {
            const missing = (error as NodeJS.ErrnoException).code === 'ENOENT';
            const status = error instanceof LocalPathError ? error.statusCode : missing ? 404 : 500;
            if (status === 500) { console.error(`[attention] ${url.pathname} failed:`, error); }
            if (res.headersSent) { res.end(); } else { sendJson(res, status, { error: missing ? 'File not found' : (error as Error).message }); }
        }
        return true;
    };
}
