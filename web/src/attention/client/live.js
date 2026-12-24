// Follows one session: reasoning, messages and tool calls in the order they happen.

(() => {
    const { STATE_LABELS, element, setText, repoName, post, connect } = window.attention;
    const byId = id => document.getElementById(id);
    const file = new URLSearchParams(location.search).get('file') ?? '';
    const KIND_LABELS = { user: 'You', thinking: 'Reasoning', message: 'Agent', approval: 'Asked for approval', error: 'Error' };
    const stepNodes = new Map();
    let timelineId = 0;
    let revision = 0;
    let isFollowing = true;
    let session;
    let lastProgress;

    // ----------------------------------------------------------------- steps

    const formatTime = time => time ? new Date(time).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '';

    function describeTool(step) {
        const seconds = step.endedAt ? (step.endedAt - step.at) / 1000 : 0;
        const result = step.status === 'running' ? 'running' : `${step.status}${seconds >= 1 ? `, ${Math.round(seconds)}s` : ''}`;
        return `${step.toolName}${step.text ? `: ${step.text}` : ''} (${result})`;
    }

    function createStep(step) {
        const body = element('div', { className: 'body' });
        if (step.kind === 'tool') {
            body.append(element('details', {}, [element('summary'), element('pre', { className: 'input' }), element('pre', { className: 'output' })]));
        } else {
            body.append(element('span', { className: 'label', textContent: KIND_LABELS[step.kind] }), element('div', { className: 'text' }));
        }
        return element('li', { className: step.fromSubagent ? 'step subagent' : 'step', dataset: { kind: step.kind } }, [element('time'), body]);
    }

    function updateStep(node, step) {
        node.dataset.status = step.status ?? '';
        setText(node.querySelector('time'), formatTime(step.at));
        if (step.kind !== 'tool') {
            // What the person typed is shown as they typed it.
            if (step.kind === 'user' || step.kind === 'approval') { setText(node.querySelector('.text'), step.text); }
            else { window.attentionMarkdown.show(node.querySelector('.text'), step.text); }
            return;
        }
        setText(node.querySelector('summary'), describeTool(step));
        for (const name of ['input', 'output']) {
            const pre = node.querySelector(`.${name}`);
            pre.hidden = !step[name];
            setText(pre, step[name] ?? '');
        }
    }

    function applySteps(answer) {
        if (answer.timelineId !== timelineId) {
            stepNodes.clear();
            byId('steps').replaceChildren();
            timelineId = answer.timelineId;
            byId('earlier').hidden = answer.earlierSteps === 0;
            setText(byId('earlier'), `Show ${answer.earlierSteps} earlier steps`);
        }
        revision = answer.revision;
        for (const step of answer.steps) {
            let node = stepNodes.get(step.id);
            if (!node) {
                node = createStep(step);
                stepNodes.set(step.id, node);
                byId('steps').append(node);
            }
            updateStep(node, step);
        }
        const hasReasoning = [...stepNodes.values()].some(node => node.dataset.kind === 'thinking');
        showNotice(!hasReasoning && answer.encryptedReasoning > 0 ? 'This model stores its reasoning encrypted, so only messages and tool calls can be shown.'
            : answer.encryptedReasoning > 0 ? `${answer.encryptedReasoning} reasoning blocks have no readable text. The others are shown.`
            : stepNodes.size === 0 ? 'Nothing has happened in this session yet.' : '');
    }

    function showNotice(text) {
        byId('notice').hidden = !text;
        setText(byId('notice'), text);
    }

    let loading;
    let isStale = false;
    let wantsAll = false;
    /** One request at a time. Updates that arrive meanwhile lead to one more. */
    function load(all = false) {
        if (loading) {
            isStale = true;
            wantsAll ||= all;
            return loading;
        }
        loading = (async () => {
            const query = new URLSearchParams({ file, timeline: all ? 0 : timelineId, since: all ? 0 : revision, ...(all ? { all: 1 } : {}) });
            const response = await fetch(`/api/attention/steps?${query}`);
            const answer = await response.json();
            if (!response.ok) { throw new Error(answer.error); }
            if (all) { timelineId = 0; }
            applySteps(answer);
            if (isFollowing && !all) { scrollToLatest(); }
        })().catch(error => showNotice(error.message)).finally(() => {
            loading = undefined;
            if (isStale) {
                const wantedAll = wantsAll;
                isStale = false;
                wantsAll = false;
                void load(wantedAll);
            }
        });
        return loading;
    }

    // ---------------------------------------------------------------- scrolling

    const scroller = document.scrollingElement;
    const scrollToLatest = () => scroller.scrollTo({ top: scroller.scrollHeight });
    window.addEventListener('scroll', () => {
        isFollowing = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 80;
        byId('follow').hidden = isFollowing;
    }, { passive: true });
    byId('follow').addEventListener('click', scrollToLatest);
    byId('earlier').addEventListener('click', () => {
        isFollowing = false;
        void load(true);
    });
    for (const [id, className] of [['show-thinking', 'hide-thinking'], ['show-tools', 'hide-tools']]) {
        const checkbox = byId(id);
        checkbox.checked = localStorage.getItem(`fluency-live-${className}`) !== '1';
        const apply = () => {
            localStorage.setItem(`fluency-live-${className}`, checkbox.checked ? '' : '1');
            byId('steps').classList.toggle(className, !checkbox.checked);
        };
        checkbox.addEventListener('change', apply);
        apply();
    }

    // ------------------------------------------------------------------- header

    byId('details').addEventListener('click', () => {
        window.parent.postMessage({ type: 'fluency-open-session', url: `/session?file=${encodeURIComponent(file)}`, title: session?.title, file }, location.origin);
    });
    byId('folder').addEventListener('click', () => {
        post('/api/open-path', { path: session.folder, mode: 'folder' }).catch(error => showNotice(error.message));
    });

    byId('focus').addEventListener('click', () => {
        post('/api/attention/focus', { key: session.key }).catch(error => showNotice(error.message));
    });

    function renderHeader(canFocusWindows) {
        const isBlocked = session && ['approval', 'question'].includes(session.state);
        byId('state').hidden = false;
        document.body.dataset.state = session?.state ?? 'idle';
        setText(byId('state'), session ? STATE_LABELS[session.state] : 'Closed');
        setText(byId('title'), session?.title || 'Untitled session');
        setText(byId('place'), session ? [session.toolName, repoName(session.folder)].filter(Boolean).join(' · ') : 'This session is no longer open.');
        byId('folder').hidden = !session?.folder;
        byId('focus').hidden = !session?.pid || !canFocusWindows;
        byId('waiting').hidden = !isBlocked || Boolean(session.reply?.requests.length);
        window.attentionReply.update(byId('reply'), session, { isOpen: true });
        if (isFollowing) { scrollToLatest(); }
        setText(byId('waiting'), isBlocked ? session.summary : '');
    }

    connect({
        state({ state }) {
            session = state.cards.find(card => card.sessionFile === file);
            renderHeader(state.canFocusWindows);
            if (session?.progress !== lastProgress) {
                lastProgress = session?.progress;
                void load();
            }
        },
    });
    void load();
})();
