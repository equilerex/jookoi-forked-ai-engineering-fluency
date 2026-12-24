import * as fs from 'fs';
import { StringDecoder } from 'string_decoder';

const READ_CHUNK_BYTES = 1024 * 1024;

/** Reads a growing JSONL file from where it last stopped. A half-written last line waits for the next read. */
export class JsonlTail {
    private offset = 0;
    private partialLine = '';
    private decoder = new StringDecoder('utf8');

    constructor(private readonly file: string, private readonly onEntry: (entry: Record<string, any>) => void) {}

    get bytesRead(): number { return this.offset; }

    /** Returns `replaced` when the file shrank. The caller then has to start over with a new tail. */
    async read(known?: { size: number }): Promise<'unchanged' | 'read' | 'replaced'> {
        const stat = known ?? await fs.promises.stat(this.file);
        if (stat.size < this.offset) { return 'replaced'; }
        if (stat.size === this.offset) {
            return 'unchanged';
        }
        const handle = await fs.promises.open(this.file, 'r');
        try {
            const buffer = Buffer.alloc(Math.min(READ_CHUNK_BYTES, stat.size - this.offset));
            while (this.offset < stat.size) {
                const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, stat.size - this.offset), this.offset);
                if (bytesRead === 0) { break; }
                this.offset += bytesRead;
                const lines = (this.partialLine + this.decoder.write(buffer.subarray(0, bytesRead))).split('\n');
                this.partialLine = lines.pop() ?? '';
                lines.forEach(line => this.parseLine(line));
            }
        } finally {
            await handle.close();
        }
        return 'read';
    }

    private parseLine(line: string): void {
        if (!line.trim()) { return; }
        let entry: unknown;
        try {
            entry = JSON.parse(line);
        } catch {
            return;
        }
        if (entry && typeof entry === 'object') { this.onEntry(entry as Record<string, any>); }
    }
}
