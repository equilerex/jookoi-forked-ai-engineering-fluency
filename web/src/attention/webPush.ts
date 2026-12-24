import * as crypto from 'crypto';
import { LocalState } from './localState';

/**
 * Sends web pushes without content. The browser wakes the service worker, which asks this server what
 * to show, so nothing about a session passes through the push service. An empty push needs only a
 * signed token (VAPID, RFC 8292) and no encryption.
 */

interface PushState {
    publicKey: string;
    privateKey: crypto.JsonWebKey;
    endpoints: string[];
}

export interface PushResult { at: number; ok: boolean; detail: string }

const STATE_FILE = 'push.json';
const TOKEN_LIFETIME_SECONDS = 12 * 60 * 60;
const MESSAGE_LIFETIME_SECONDS = 12 * 60 * 60;
const SEND_TIMEOUT_MS = 10_000;
const MAX_ENDPOINTS = 10;

/** Push services of Chrome, Firefox, Edge and Safari. Anything else is refused. */
const PUSH_HOSTS = [/^fcm\.googleapis\.com$/, /^[\w-]+\.google\.com$/, /\.push\.services\.mozilla\.com$/, /\.notify\.windows\.com$/, /\.push\.apple\.com$/];

const encode = (value: object): string => Buffer.from(JSON.stringify(value)).toString('base64url');

export function isPushEndpoint(value: unknown): value is string {
    if (typeof value !== 'string' || value.length > 2048 || !URL.canParse(value)) { return false; }
    const url = new URL(value);
    return url.protocol === 'https:' && !url.port && !url.username && PUSH_HOSTS.some(host => host.test(url.hostname));
}

export class WebPush {
    private state: PushState;
    lastResult?: PushResult;

    constructor(private readonly storage: LocalState, private readonly send: typeof fetch = fetch) {
        this.state = storage.read<PushState | null>(STATE_FILE, null) ?? this.createState();
    }

    private createState(): PushState {
        const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
        const { x, y } = publicKey.export({ format: 'jwk' });
        const rawKey = Buffer.concat([Buffer.from([4]), Buffer.from(x as string, 'base64url'), Buffer.from(y as string, 'base64url')]);
        return { publicKey: rawKey.toString('base64url'), privateKey: privateKey.export({ format: 'jwk' }), endpoints: [] };
    }

    get publicKey(): string { return this.state.publicKey; }

    get subscriptionCount(): number { return this.state.endpoints.length; }

    subscribe(endpoint: string): void {
        if (this.state.endpoints.includes(endpoint)) { return; }
        this.state.endpoints = [...this.state.endpoints, endpoint].slice(-MAX_ENDPOINTS);
        this.storage.write(STATE_FILE, this.state);
    }

    async wakeBrowsers(now: number): Promise<void> {
        const results = await Promise.all(this.state.endpoints.map(endpoint => this.sendTo(endpoint, now)));
        const failed = results.find(result => !result.ok);
        const succeeded = results.find(result => result.ok);
        this.lastResult = succeeded ?? failed ?? { at: now, ok: false, detail: 'No browser has subscribed yet' };
        const expired = this.state.endpoints.filter((_, index) => results[index].expired);
        if (expired.length > 0) {
            this.state.endpoints = this.state.endpoints.filter(endpoint => !expired.includes(endpoint));
            this.storage.write(STATE_FILE, this.state);
        }
    }

    private async sendTo(endpoint: string, now: number): Promise<PushResult & { expired: boolean }> {
        try {
            const response = await this.send(endpoint, {
                method: 'POST',
                redirect: 'error',
                signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
                headers: {
                    Authorization: `vapid t=${this.createToken(new URL(endpoint).origin, now)}, k=${this.state.publicKey}`,
                    TTL: String(MESSAGE_LIFETIME_SECONDS),
                    Urgency: 'high',
                    // Only the newest undelivered push matters, because each one shows everything waiting.
                    Topic: 'attention',
                    'Content-Length': '0',
                },
            });
            await response.arrayBuffer();
            return { at: now, ok: response.ok, detail: `Push service answered ${response.status}`, expired: response.status === 404 || response.status === 410 };
        } catch (error) {
            const cause = (error as { cause?: { code?: string } }).cause?.code;
            return { at: now, ok: false, detail: `Push service not reachable (${cause ?? (error as Error).name})`, expired: false };
        }
    }

    private createToken(audience: string, now: number): string {
        const unsigned = `${encode({ typ: 'JWT', alg: 'ES256' })}.${encode({
            aud: audience,
            exp: Math.floor(now / 1000) + TOKEN_LIFETIME_SECONDS,
            sub: 'mailto:attention@localhost',
        })}`;
        const key = crypto.createPrivateKey({ key: this.state.privateKey, format: 'jwk' });
        return `${unsigned}.${crypto.sign('sha256', Buffer.from(unsigned), { key, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`;
    }
}
