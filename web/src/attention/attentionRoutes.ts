import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import { LocalPathError } from '../localPathOpener';
import { assertLocalHost, assertLocalJsonPost, assertLoopback, readRequestBody } from '../localRequest';
import { VSCODE_DARK_VARS, VSCODE_LIGHT_VARS } from '../themeVars';
import { AttentionService, FeedEvent, FeedState } from './attentionService';
import { LiveTimelines } from './liveTimelines';
import { isPushEndpoint } from './webPush';

const MAX_BODY_BYTES = 8 * 1024;
const KEEP_ALIVE_MS = 25_000;
const CLIENT_FILES: Record<string, string> = {
    '/sw.js': 'sw.js',
    '/attention/shell.js': 'shell.js',
    '/attention/shell.css': 'shell.css',
    '/attention/stream-worker.js': 'stream-worker.js',
    '/attention/feed.js': 'feed.js',
    '/attention/live.js': 'live.js',
    '/attention/shared.js': 'shared.js',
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

const POST_ACTIONS: Record<string, (service: AttentionService, body: Body) => unknown> = {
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
            const action = req.method === 'POST' ? POST_ACTIONS[url.pathname] : undefined;
            if (!action) { throw new LocalPathError(405, 'Not supported'); }
            assertLocalJsonPost(req);
            let body: unknown;
            try {
                body = JSON.parse(await readRequestBody(req, MAX_BODY_BYTES) || '{}');
            } catch (error) {
                throw error instanceof LocalPathError ? error : new LocalPathError(400, 'Request body must be JSON');
            }
            sendJson(res, 200, await action(service, (body ?? {}) as Body));
        } catch (error) {
            const missing = (error as NodeJS.ErrnoException).code === 'ENOENT';
            const status = error instanceof LocalPathError ? error.statusCode : missing ? 404 : 500;
            if (status === 500) { console.error(`[attention] ${url.pathname} failed:`, error); }
            if (res.headersSent) { res.end(); } else { sendJson(res, status, { error: missing ? 'File not found' : (error as Error).message }); }
        }
        return true;
    };
}
