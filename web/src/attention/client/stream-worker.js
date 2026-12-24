// One event stream for all fluency tabs. Browsers allow about six connections per site, so a stream
// per tab would block every other request once a few tabs are open.

const ports = new Set();
let lastState;
let isConnected = false;

const broadcast = message => ports.forEach(port => port.postMessage(message));

const stream = new EventSource('/api/attention/events');
stream.addEventListener('open', () => {
    isConnected = true;
    broadcast({ type: 'connection', isConnected });
});
stream.addEventListener('error', () => {
    isConnected = false;
    broadcast({ type: 'connection', isConnected });
});
stream.addEventListener('state', event => {
    lastState = JSON.parse(event.data);
    broadcast({ type: 'state', state: lastState });
});
stream.addEventListener('alert', () => broadcast({ type: 'alert' }));

self.addEventListener('connect', event => {
    const [port] = event.ports;
    ports.add(port);
    port.addEventListener('message', ({ data }) => { if (data === 'close') { ports.delete(port); } });
    port.start();
    port.postMessage({ type: 'connection', isConnected });
    if (lastState) { port.postMessage({ type: 'state', state: lastState }); }
});
