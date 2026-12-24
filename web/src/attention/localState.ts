import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { AttentionConfig } from './types';

const DEFAULT_CONFIG: AttentionConfig = { push: true, preview: true, tools: {} };

/** Small JSON files in the feed's own folder. Readable only by this user, because one holds the push key. */
export class LocalState {
    constructor(readonly folder = process.env.JOOKOI_ATTENTION_HOME?.trim() || path.join(os.homedir(), '.jookoi-attention')) {}

    /** Returns the fallback for a missing file. A broken one is reported and left alone. */
    read<T>(name: string, fallback: T): T {
        const file = path.join(this.folder, name);
        try {
            return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
                console.error(`[attention] could not read ${file}: ${(error as Error).message}`);
            }
            return fallback;
        }
    }

    write(name: string, value: unknown): void {
        fs.mkdirSync(this.folder, { recursive: true, mode: 0o700 });
        const file = path.join(this.folder, name);
        const temporary = `${file}.${process.pid}.tmp`;
        fs.writeFileSync(temporary, JSON.stringify(value, null, 2), { mode: 0o600 });
        fs.renameSync(temporary, file);
    }

    config(): AttentionConfig {
        const stored = this.read<Partial<AttentionConfig>>('config.json', {});
        return { ...DEFAULT_CONFIG, ...stored, tools: stored.tools ?? {} };
    }
}
