import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/** Adds the feed's two hooks to the user's Claude Code settings, and removes them. Everything else stays as it is. */

type Fields = Record<string, any>;

export const PERMISSION_PATH = '/api/attention/hook/claude/permission';
export const MESSAGE_PATH = '/api/attention/hook/claude/message';
const SCRIPT_NAME = 'claude-message-hook.js';
/** Longer than anybody leaves a question open. The feed lets go of a call as soon as it is settled. */
const HOOK_TIMEOUT_SECONDS = 24 * 60 * 60;

const isOurs = (hook: Fields): boolean =>
    String(hook?.url ?? '').endsWith(PERMISSION_PATH) || (Array.isArray(hook?.args) && hook.args.some((arg: unknown) => String(arg).endsWith(SCRIPT_NAME)));

export class ClaudeHookSettings {
    constructor(
        private readonly file = path.join(process.env.CLAUDE_CONFIG_DIR?.trim() || path.join(os.homedir(), '.claude'), 'settings.json'),
        private readonly script = path.join(__dirname, 'attention', SCRIPT_NAME),
    ) {}

    private read(): Fields {
        try {
            const settings = JSON.parse(fs.readFileSync(this.file, 'utf8').replace(/^\uFEFF/, ''));
            if (!settings || typeof settings !== 'object' || Array.isArray(settings)) { throw new SyntaxError('not an object'); }
            return settings;
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') { return {}; }
            throw error;
        }
    }

    private hooksFor(origin: string): Record<string, Fields> {
        return {
            PermissionRequest: { type: 'http', url: `${origin}${PERMISSION_PATH}`, timeout: HOOK_TIMEOUT_SECONDS },
            Stop: { type: 'command', command: process.execPath, args: [this.script, `${origin}${MESSAGE_PATH}`], asyncRewake: true, timeout: HOOK_TIMEOUT_SECONDS },
        };
    }

    isConnected(origin: string): boolean {
        try {
            const { hooks = {} } = this.read();
            return Object.entries(this.hooksFor(origin)).every(([event, expected]) =>
                Array.isArray(hooks[event]) && hooks[event].some((group: Fields) => group?.hooks?.some?.((hook: Fields) => JSON.stringify(hook) === JSON.stringify(expected))));
        } catch {
            return false;
        }
    }

    connect(origin: string): void { this.change(this.hooksFor(origin)); }

    disconnect(): void { this.change({}); }

    private change(additions: Record<string, Fields>): void {
        const settings = this.read();
        const hooks: Fields = { ...settings.hooks };
        for (const [event, groups] of Object.entries(hooks)) {
            if (!Array.isArray(groups)) { continue; }
            hooks[event] = groups
                .map((group: Fields) => Array.isArray(group?.hooks) && group.hooks.some(isOurs) ? { ...group, hooks: group.hooks.filter((hook: Fields) => !isOurs(hook)) } : group)
                .filter((group: Fields, index: number) => group === groups[index] || group.hooks.length > 0);
            if (hooks[event].length === 0 && groups.length > 0) { delete hooks[event]; }
        }
        for (const [event, hook] of Object.entries(additions)) { hooks[event] = [...(hooks[event] ?? []), { hooks: [hook] }]; }
        const { hooks: previous, ...rest } = settings;
        this.write(Object.keys(hooks).length > 0 || previous !== undefined && Object.keys(previous).length === 0 ? { ...rest, hooks } : rest);
    }

    private write(settings: Fields): void {
        fs.mkdirSync(path.dirname(this.file), { recursive: true });
        // Settings can be a link into a dotfiles folder. Replace the file it points to, not the link.
        const target = fs.existsSync(this.file) ? fs.realpathSync(this.file) : this.file;
        const temporary = `${target}.${process.pid}.tmp`;
        if (fs.existsSync(target)) { fs.copyFileSync(target, `${target}.before-attention-feed`); }
        fs.writeFileSync(temporary, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 });
        fs.renameSync(temporary, target);
    }
}
