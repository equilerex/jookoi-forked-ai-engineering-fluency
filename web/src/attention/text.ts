import * as crypto from 'crypto';

const MAX_SUMMARY_LENGTH = 500;

/** One line of plain text, cut to a length that fits a card. */
export function shorten(value: unknown, maxLength = MAX_SUMMARY_LENGTH): string {
    if (typeof value !== 'string') { return ''; }
    const text = value.replace(/\s+/g, ' ').trim();
    return text.length > maxLength ? `${text.slice(0, maxLength - 1)}…` : text;
}

/** Markdown without its marks, for one-line overviews and notifications. Slow on very long text, so pass only the part that is shown. */
export function withoutMarkdown(value: string): string {
    return value
        .replace(/^ *(`{3,}|~{3,}).*$/gm, '')
        .replace(/^ {0,3}(#{1,6}|>)\s+/gm, '')
        .replace(/!?\[([^[\]]*)\]\([^)\s]*\)/g, '$1')
        .replace(/(\*\*|~~)(?=\S)(.*?\S)\1/g, '$2')
        .replace(/(^|[\s(])\*(?=\S)([^*\n]*[^\s*])\*(?=[\s).,:;!?]|$)/gm, '$1$2')
        .replace(/(`+)([^`]+)\1/g, '$2');
}

const MAX_MESSAGE_LENGTH = 20_000;

/** What a card shows of the message that ended a turn. */
export function lastMessage(value: string): { state: 'question' | 'review'; summary: string; message: string } {
    return {
        state: endsWithQuestion(value) ? 'question' : 'review',
        summary: shortenFromEnd(withoutMarkdown(value.slice(-4 * MAX_SUMMARY_LENGTH))),
        message: value.length > MAX_MESSAGE_LENGTH ? `${value.slice(0, MAX_MESSAGE_LENGTH)}\n\n… cut` : value.trim(),
    };
}

/** The end of a message, where an agent puts its question or conclusion. */
export function shortenFromEnd(value: string, maxLength = MAX_SUMMARY_LENGTH): string {
    const text = value.replace(/\s+/g, ' ').trim();
    return text.length > maxLength ? `…${text.slice(1 - maxLength)}` : text;
}

/** A guess: the last message ends by asking something. */
export function endsWithQuestion(value: string): boolean {
    return /\?["'”’)\]*_`]*$/.test(value.trim());
}

/** A tool's whole input as readable text: a shell command as it is, otherwise one block per field. */
export function describeInput(toolName: string, input: Record<string, unknown>): string {
    const show = (value: unknown): string => typeof value === 'string' ? value : JSON.stringify(value, null, 2) ?? '';
    if (typeof input.command === 'string' && (toolName === 'Bash' || toolName === 'PowerShell')) {
        // Here the description is only a label for the command. In any other tool it can be content.
        const { command, description, ...rest } = input;
        const extra = Object.entries(rest).map(([name, value]) => `${name}: ${show(value)}`);
        return [command, ...extra].join('\n');
    }
    return Object.entries(input).map(([name, value]) => `${name}: ${show(value)}`).join('\n');
}

/** Reads the question out of an "ask the user" tool call, whichever common field holds it. */
export function questionFrom(input: unknown): string {
    if (!input || typeof input !== 'object') { return ''; }
    const fields = input as Record<string, unknown>;
    for (const name of ['question', 'message', 'prompt', 'header']) {
        if (typeof fields[name] === 'string') { return shorten(fields[name]); }
    }
    if (Array.isArray(fields.questions)) {
        return shorten(fields.questions.map(item => typeof item === 'string' ? item : questionFrom(item)).filter(Boolean).join(' '));
    }
    return '';
}

/** Recognises the same tool call in a hook call and in the transcript. Hooks do not name its id. */
export function callFingerprint(name: string, input: unknown): string {
    return crypto.createHash('sha1').update(`${name}\n${JSON.stringify(input)}`).digest('hex');
}
