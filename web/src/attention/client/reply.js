// The answer form of one session: options of a question, approve or decline, or a free message.
// Used by the Attention page and the live session view.

window.attentionReply = (() => {
    const { element, setText, post, renderList } = window.attention;
    const drafts = new Map();

    /** A text field that sends with Enter. Text typed here survives when the form is drawn again. */
    function textField(label, draftKey, submit) {
        const field = element('textarea', { rows: 1, placeholder: label, value: drafts.get(draftKey) ?? '' });
        field.setAttribute('aria-label', label);
        field.addEventListener('input', () => drafts.set(draftKey, field.value));
        field.addEventListener('keydown', event => {
            if (event.key !== 'Enter' || event.shiftKey) { return; }
            event.preventDefault();
            if (!event.isComposing) { submit(); }
        });
        return field;
    }

    /** Disables the form while sending. A failed send leaves it as it was, with the reason. */
    async function send(container, path, body, draftKey) {
        const controls = [...container.querySelectorAll('button, textarea')];
        const status = container.querySelector('[role="status"]');
        controls.forEach(control => { control.disabled = true; });
        try {
            await post(path, body);
            drafts.delete(draftKey);
            container.querySelectorAll('textarea').forEach(field => { field.value = ''; });
            setText(status, 'Sent.');
        } catch (error) {
            setText(status, error.message);
        }
        controls.forEach(control => { control.disabled = false; });
    }

    const button = (label, onclick, className = '') => element('button', { type: 'button', className, onclick, textContent: label });

    // ---------------------------------------------------------------- clicks on a form that just moved

    /** Long enough to notice that something else is under the pointer now. */
    const JUST_MOVED_MS = 600;
    const places = new WeakMap();
    let isMeasuring = false;
    let formInUse;

    /** Notes where a form is, and says whether it got there only a moment ago. */
    function hasJustMoved(form) {
        const top = form.getBoundingClientRect().top + (form.closest('.live-footer') ? 0 : window.scrollY);
        const place = places.get(form);
        if (!place || Math.abs(place.top - top) > 2) { places.set(form, { top, movedAt: performance.now() }); }
        return performance.now() - places.get(form).movedAt < JUST_MOVED_MS;
    }

    function noteMoves() {
        if (isMeasuring) { return; }
        isMeasuring = true;
        requestAnimationFrame(() => {
            isMeasuring = false;
            document.querySelectorAll('.request').forEach(hasJustMoved);
        });
    }

    document.addEventListener('pointerdown', () => { formInUse = document.activeElement?.closest('.request'); }, true);

    /** Another request can slide under the pointer. Such a click must not approve it. Keyboard clicks are aimed. */
    document.addEventListener('click', event => {
        const form = event.target.closest?.('button') && event.target.closest('.request');
        if (!form || event.detail === 0 || form === formInUse || !hasJustMoved(form)) { return; }
        event.stopPropagation();
        event.preventDefault();
        setText(form.querySelector('[role="status"]'), 'This just appeared here. Click again if you mean it.');
    }, true);

    // ---------------------------------------------------------------- forms

    function questionForm(container, { id, questions }) {
        const chosen = questions.map(() => new Set());
        // A single question with one possible answer is sent by the click itself.
        const isOneClick = questions.length === 1 && !questions[0].multiSelect;
        const submit = () => {
            const answers = Object.fromEntries(questions.map(({ question }, index) =>
                [question, [...chosen[index], fields[index].value.trim()].filter(Boolean).join(', ')]));
            return send(container, '/api/attention/answer', { id, choice: 'answer', answers }, `${id}-0`);
        };
        const fields = questions.map((question, index) => {
            const field = textField(question.multiSelect ? 'Add your own answer' : 'Or type your own answer', `${id}-${index}`, submit);
            if (!question.multiSelect) { field.addEventListener('input', () => choose(index, undefined)); }
            return field;
        });
        const optionButtons = questions.map((question, index) => question.options.map(({ label, description }) => {
            const option = element('button', { type: 'button', className: 'choice', onclick: () => choose(index, label) }, [label]);
            if (description) { option.append(element('small', { textContent: description })); }
            option.dataset.label = label;
            option.setAttribute('aria-pressed', 'false');
            return option;
        }));

        function choose(index, label) {
            const selection = chosen[index];
            const wasChosen = selection.has(label);
            if (!questions[index].multiSelect) { selection.clear(); }
            if (wasChosen && !isOneClick) { selection.delete(label); }
            else if (label !== undefined) { selection.add(label); }
            if (label !== undefined && !questions[index].multiSelect) { fields[index].value = ''; }
            optionButtons[index].forEach(option => option.setAttribute('aria-pressed', String(selection.has(option.dataset.label))));
            if (isOneClick && label !== undefined) { void submit(); }
        }

        return [
            ...questions.map((question, index) => element('fieldset', {}, [
                element('legend', { textContent: question.question }),
                element('div', { className: 'choices' }, [...optionButtons[index], fields[index]]),
            ])),
            button(isOneClick ? 'Send my own answer' : 'Send answers', submit, isOneClick ? '' : 'primary'),
        ];
    }

    function approvalForm(container, { id, kind, toolName, detail, alwaysAllow }) {
        const isPlan = kind === 'plan';
        const answer = choice => send(container, '/api/attention/answer', { id, choice, message: reason.value }, id);
        const reason = textField(isPlan ? 'What should change?' : 'What should it do instead?', id, () => answer('deny'));
        return [
            element('strong', { textContent: isPlan ? 'Approve this plan?' : `Allow ${toolName}?` }),
            element('pre', { textContent: detail, tabIndex: 0 }),
            element('div', { className: 'row' }, [
                button(isPlan ? 'Approve plan' : 'Allow once', () => answer('allow'), 'primary'),
                ...(alwaysAllow ? [button(`Always allow ${alwaysAllow.join(', ')}`, () => answer('always'))] : []),
            ]),
            element('div', { className: 'row' }, [reason, button(isPlan ? 'Ask for changes' : 'Decline', () => answer('deny'))]),
        ];
    }

    function messageForm(container, key, mode, isOpen) {
        const submit = () => {
            if (field.value.trim()) { void send(container, '/api/attention/message', { key, text: field.value }, key); }
        };
        const label = mode === 'now' ? 'Reply to this session' : 'Message for when it finishes this turn';
        const field = textField(label, key, submit);
        const form = element('div', { className: 'row' }, [field, button('Send', submit)]);
        return isOpen ? [form] : [element('details', {}, [element('summary', { className: 'muted', textContent: 'Send a message' }), form])];
    }

    const status = () => element('p', { role: 'status' });

    function createRequest(request) {
        const form = element('div', { className: 'request' });
        form.append(...(request.kind === 'question' ? questionForm(form, request) : approvalForm(form, request)), status());
        return form;
    }

    /** A message that has not reached the session, with a way to take it back. */
    function messageNote(container, key, { message, queuedMessage, undeliveredMessage }) {
        const text = undeliveredMessage ?? queuedMessage;
        return [
            element('p', { textContent: `${undeliveredMessage ? 'Not sent, because the turn was stopped' : 'Waiting to be sent'}: ${text}` }),
            element('div', { className: 'row' }, [
                ...(undeliveredMessage && message ? [button('Send again', () => send(container, '/api/attention/message', { key, text }))] : []),
                button(undeliveredMessage ? 'Discard' : 'Cancel message', () => send(container, '/api/attention/message/discard', { key })),
            ]),
            status(),
        ];
    }

    /** Draws a part again only when it asks for something else, so typing is never interrupted. */
    function updatePart(part, shape, create) {
        part.hidden = !shape;
        if (part.dataset.shape === shape) { return; }
        part.dataset.shape = shape;
        part.replaceChildren(...(shape ? create() : []));
    }

    function update(container, card, { isOpen }) {
        const reply = card?.reply;
        const { requests = [], message, queuedMessage, undeliveredMessage } = reply ?? {};
        if (container.children.length === 0) {
            container.append(element('div', { className: 'requests' }), element('div', { className: 'message' }), element('div', { className: 'message-note muted' }));
        }
        const [requestsPart, messagePart, notePart] = container.children;
        container.hidden = !reply;
        requestsPart.hidden = requests.length === 0;
        renderList(requestsPart, requests.map(request => ({ ...request, key: request.id })), createRequest, () => undefined);
        updatePart(messagePart, requests.length === 0 && message ? `${message}-${isOpen}` : '', () => [...messageForm(messagePart, card.key, message, isOpen), status()]);
        updatePart(notePart, undeliveredMessage ? `undelivered-${message ?? ''}-${undeliveredMessage}` : queuedMessage ? `queued-${queuedMessage}` : '',
            () => messageNote(notePart, card.key, reply));
        noteMoves();
    }

    return { update };
})();
