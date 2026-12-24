import * as http from 'http';
import { LocalPathError } from './localPathOpener';

export async function readRequestBody(req: http.IncomingMessage, maxBytes = Infinity): Promise<string> {
    return new Promise((resolve, reject) => {
        const chunks: Buffer[] = [];
        let receivedBytes = 0;
        req.on('data', (chunk: Buffer) => {
            receivedBytes += chunk.length;
            if (receivedBytes > maxBytes) {
                reject(new LocalPathError(413, 'Request body too large'));
                req.destroy();
                return;
            }
            chunks.push(chunk);
        });
        req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
        req.on('error', reject);
    });
}

export function assertLoopback(req: http.IncomingMessage): void {
    const remoteAddress = req.socket.remoteAddress ?? '';
    const isLoopback = remoteAddress === '127.0.0.1' || remoteAddress === '::1' || remoteAddress === '::ffff:127.0.0.1';
    if (!isLoopback) { throw new LocalPathError(403, 'Only requests from this machine are accepted'); }
}

/** Refuses another site that points its own domain name at this machine. */
export function assertLocalHost(req: http.IncomingMessage): void {
    if (!/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(req.headers.host ?? '')) {
        throw new LocalPathError(403, 'Only localhost addresses are accepted');
    }
}

export function isLocalRequest(req: http.IncomingMessage): boolean {
    try {
        assertLoopback(req);
        assertLocalHost(req);
        return true;
    } catch {
        return false;
    }
}

/** Refuses anything but a same-machine, same-origin JSON POST, so other pages cannot trigger an action. */
export function assertLocalJsonPost(req: http.IncomingMessage): void {
    assertLoopback(req);

    const contentType = req.headers['content-type'] ?? '';
    if (!contentType.toLowerCase().startsWith('application/json')) {
        throw new LocalPathError(415, 'Content-Type must be application/json');
    }

    const fetchSite = req.headers['sec-fetch-site'];
    if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') {
        throw new LocalPathError(403, 'Cross-site request refused');
    }
    if (req.headers.origin && req.headers.origin !== `http://${req.headers.host}`) {
        throw new LocalPathError(403, 'Cross-origin request refused');
    }
}
