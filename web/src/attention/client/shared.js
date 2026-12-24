// Helpers shared by the page shell, the Attention page and the live session view.

window.attention = (() => {
    const STATE_LABELS = {
        approval: 'Needs approval',
        question: 'Question',
        review: 'Finished',
        'maybe-waiting': 'Maybe waiting',
        running: 'Working',
        idle: 'Idle',
    };

    /** Creates an element. Text is always set as text, so session content can never become markup. */
    function element(tag, properties = {}, children = []) {
        const node = document.createElement(tag);
        const { dataset, ...rest } = properties;
        Object.assign(node, rest);
        Object.assign(node.dataset, dataset);
        node.append(...children);
        return node;
    }

    function setText(node, text) {
        if (node.textContent !== text) { node.textContent = text; }
    }

    function ago(time, now = Date.now()) {
        const seconds = Math.max(0, Math.round((now - time) / 1000));
        if (seconds < 60) { return `${seconds}s`; }
        if (seconds < 3600) { return `${Math.floor(seconds / 60)}m`; }
        return `${Math.floor(seconds / 3600)}h ${Math.floor(seconds % 3600 / 60)}m`;
    }

    const repoName = folder => folder.split(/[\\/]/).filter(Boolean).pop() ?? '';

    const liveUrl = session => `/session?view=live&file=${encodeURIComponent(session.sessionFile)}`;

    const stepText = step => step ? (step.kind === 'thinking' ? `💭 ${step.text}` : step.kind === 'user' ? `You: ${step.text}` : step.text) : '';

    async function post(path, body) {
        const response = await fetch(path, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
        });
        const result = await response.json().catch(() => ({}));
        if (!response.ok) { throw new Error(result.error ?? `The server answered ${response.status}`); }
        return result;
    }

    /** Calls the handlers with everything the shared stream sends. */
    function connect(handlers) {
        const worker = new SharedWorker('/attention/stream-worker.js', { name: 'attention' });
        worker.port.addEventListener('message', ({ data }) => handlers[data.type]?.(data));
        worker.port.start();
        window.addEventListener('pagehide', () => worker.port.postMessage('close'));
        window.addEventListener('pageshow', event => { if (event.persisted) { location.reload(); } });
    }

    /** Reuses the element of each item. The one that has the focus is never moved, because moving it would drop the focus. */
    function renderList(container, items, create, update) {
        const existing = new Map([...container.children].map(node => [node.dataset.key, node]));
        const keys = new Set(items.map(item => item.key));
        existing.forEach((node, key) => { if (!keys.has(key)) { node.remove(); } });
        items.forEach((item, position) => {
            const node = existing.get(item.key) ?? create(item);
            node.dataset.key = item.key;
            update(node, item);
            if (node.contains(document.activeElement)) {
                while (container.children[position] !== node) { container.append(container.children[position]); }
            } else if (container.children[position] !== node) { container.insertBefore(node, container.children[position] ?? null); }
        });
    }

    return { STATE_LABELS, element, setText, ago, repoName, liveUrl, stepText, post, connect, renderList };
})();
