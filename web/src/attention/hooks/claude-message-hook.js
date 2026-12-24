// Runs when a Claude Code session finishes a turn. Waits for a message typed in the feed and hands it
// to the session: with "asyncRewake", exit code 2 starts a new turn with what is on stderr.

const http = require('http');

const [url] = process.argv.slice(2);
const RETRY_MS = 5_000;
/** Long enough to find a restarted server again. A server that is not running is not waited for. */
const GIVE_UP_MS = 2 * 60_000;
let lastContactAt = Date.now();

/** The server answers at once, and ends the answer when there is a message or no reason to wait. */
function waitForMessage(sessionId) {
    let hasEnded = false;
    const retry = () => {
        if (hasEnded) { return; }
        hasEnded = true;
        if (Date.now() - lastContactAt < GIVE_UP_MS) { setTimeout(waitForMessage, RETRY_MS, sessionId); }
    };
    const request = http.request(url, { method: 'POST', headers: { 'Content-Type': 'application/json' } }, response => {
        let message = '';
        response.setEncoding('utf8');
        response.on('data', chunk => { message += chunk; });
        response.on('end', () => {
            hasEnded = true;
            if (response.statusCode !== 200 || !message) { return; }
            process.exitCode = 2;
            process.stderr.write(message);
        });
        response.on('close', () => {
            lastContactAt = Date.now();
            retry();
        });
    });
    request.on('error', retry);
    request.end(JSON.stringify({ session_id: sessionId }));
}

let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => { input += chunk; });
process.stdin.on('end', () => waitForMessage(JSON.parse(input).session_id));
