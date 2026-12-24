import * as os from 'os';
import * as path from 'path';
import { JsonlTail } from './jsonlTail';
import { applyClaudeEntry, applyCopilotEvent, createAntigravityReader, Step, TimelineBuilder } from './timeline';

/** Files the live view may read, by tool. Any other path is refused. */
const TRANSCRIPT_PATTERNS = {
    copilot: /^[^/\\]+[/\\]events\.jsonl$/,
    antigravity: /^[^/\\]+[/\\]\.system_generated[/\\]logs[/\\]transcript\.jsonl$/,
    claude: /^[^/\\]+[/\\][^/\\]+\.jsonl$/,
};
type Tool = keyof typeof TRANSCRIPT_PATTERNS;

const MAX_STEPS = 5_000;
const MAX_OPEN_TIMELINES = 8;
const FIRST_LOAD_STEPS = 300;

interface OpenTimeline { id: number; builder: TimelineBuilder; tail: JsonlTail }

export interface StepsResponse {
    /** Changes when the file was replaced, so the client starts over. */
    timelineId: number;
    revision: number;
    steps: Step[];
    /** Steps left out of this answer, available with `all`. */
    earlierSteps: number;
    encryptedReasoning: number;
}

export type TranscriptRoots = Record<Tool, string>;

const defaultRoots = (): TranscriptRoots => ({
    copilot: path.join(process.env.COPILOT_HOME?.trim() || path.join(os.homedir(), '.copilot'), 'session-state'),
    antigravity: path.join(os.homedir(), '.gemini', 'antigravity-cli', 'brain'),
    claude: path.join(process.env.CLAUDE_CONFIG_DIR?.trim() || path.join(os.homedir(), '.claude'), 'projects'),
});

/** Full step history of the few sessions that are being watched. */
export class LiveTimelines {
    private open = new Map<string, OpenTimeline>();
    private pending = new Map<string, Promise<OpenTimeline>>();
    private nextId = 1;

    constructor(private readonly roots = defaultRoots()) {}

    toolFor(file: string): Tool | undefined {
        const resolved = path.resolve(file);
        return (Object.keys(TRANSCRIPT_PATTERNS) as Tool[]).find(tool => {
            const relative = path.relative(this.roots[tool], resolved);
            return !relative.startsWith('..') && TRANSCRIPT_PATTERNS[tool].test(relative);
        });
    }

    async steps(file: string, since: { timelineId: number; revision: number }, all: boolean): Promise<StepsResponse | undefined> {
        const tool = this.toolFor(file);
        if (!tool) { return undefined; }
        const timeline = await this.refresh(path.resolve(file), tool);
        const isContinuing = since.timelineId === timeline.id;
        const changed = timeline.builder.all().filter(step => !isContinuing || step.revision > since.revision);
        const steps = isContinuing || all ? changed : changed.slice(-FIRST_LOAD_STEPS);
        return {
            timelineId: timeline.id,
            revision: timeline.builder.revision,
            steps,
            earlierSteps: changed.length - steps.length,
            encryptedReasoning: timeline.builder.encryptedReasoning,
        };
    }

    /** One read per file at a time, so two requests cannot read the same bytes twice. */
    private async refresh(file: string, tool: Tool): Promise<OpenTimeline> {
        const previous = this.pending.get(file) ?? Promise.resolve();
        const current = previous.then(() => undefined, () => undefined).then(() => this.readNew(file, tool));
        this.pending.set(file, current);
        try {
            return await current;
        } finally {
            if (this.pending.get(file) === current) { this.pending.delete(file); }
        }
    }

    private async readNew(file: string, tool: Tool): Promise<OpenTimeline> {
        let timeline = this.open.get(file) ?? this.create(file, tool);
        this.open.delete(file);
        if (await timeline.tail.read() === 'replaced') {
            timeline = this.create(file, tool);
            await timeline.tail.read();
        }
        // Set again after a complete read, which also makes it the most recently used one.
        this.open.set(file, timeline);
        if (this.open.size > MAX_OPEN_TIMELINES) { this.open.delete(this.open.keys().next().value as string); }
        return timeline;
    }

    private create(file: string, tool: Tool): OpenTimeline {
        const builder = new TimelineBuilder(MAX_STEPS);
        const readers = {
            copilot: (entry: Record<string, any>) => applyCopilotEvent(builder, entry),
            antigravity: createAntigravityReader(builder),
            claude: (entry: Record<string, any>) => applyClaudeEntry(builder, entry),
        };
        return { id: Date.now() * 100 + this.nextId++ % 100, builder, tail: new JsonlTail(file, readers[tool]) };
    }
}
