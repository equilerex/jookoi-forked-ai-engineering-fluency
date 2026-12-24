import * as crypto from 'crypto';

const MAX_SUMMARY_LENGTH = 500;

/** One line of plain text, cut to a length that fits a card. */
export function shorten(value: unknown, maxLength = MAX_SUMMARY_LENGTH): string {
    if (typeof value !== 'string') { return ''; }
    const text = value.replace(/\s+/g, ' ').trim();
    return text.length > maxLength ? `${text.slice(0, maxLength - 1)}…` : text;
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
