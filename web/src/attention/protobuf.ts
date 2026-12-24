/**
 * Just enough protobuf to read single fields by number. Written from the public wire format
 * (https://protobuf.dev/programming-guides/encoding/), without a schema.
 */
export type ProtoValue = number | Uint8Array;

function readVarint(bytes: Uint8Array, start: number): { value: number; next: number } {
    let value = 0;
    let scale = 1;
    for (let position = start; position < bytes.length && position < start + 10; position++) {
        value += (bytes[position] & 0x7f) * scale;
        if (bytes[position] < 0x80) { return { value, next: position + 1 }; }
        scale *= 128;
    }
    throw new Error('Truncated protobuf number');
}

export class ProtoMessage {
    private constructor(private readonly fields: Map<number, ProtoValue[]>) {}

    static parse(bytes: Uint8Array): ProtoMessage {
        const fields = new Map<number, ProtoValue[]>();
        let position = 0;
        while (position < bytes.length) {
            const tag = readVarint(bytes, position);
            position = tag.next;
            const wireType = tag.value % 8;
            let value: ProtoValue;
            if (wireType === 0) {
                const number = readVarint(bytes, position);
                value = number.value;
                position = number.next;
            } else {
                let length = wireType === 1 ? 8 : 4;
                if (wireType === 2) {
                    const size = readVarint(bytes, position);
                    length = size.value;
                    position = size.next;
                } else if (wireType !== 1 && wireType !== 5) {
                    throw new Error(`Unsupported protobuf wire type ${wireType}`);
                }
                if (position + length > bytes.length) { throw new Error('Truncated protobuf field'); }
                value = bytes.subarray(position, position + length);
                position += length;
            }
            const number = Math.floor(tag.value / 8);
            fields.set(number, [...(fields.get(number) ?? []), value]);
        }
        return new ProtoMessage(fields);
    }

    get isEmpty(): boolean { return this.fields.size === 0; }

    has(field: number): boolean { return this.fields.has(field); }

    number(field: number): number | undefined {
        const value = this.fields.get(field)?.at(-1);
        return typeof value === 'number' ? value : undefined;
    }

    text(field: number): string {
        const value = this.fields.get(field)?.at(-1);
        return value instanceof Uint8Array ? Buffer.from(value).toString('utf8') : '';
    }

    /** An empty message when the field is missing or is not a message. */
    message(field: number): ProtoMessage {
        const value = this.fields.get(field)?.at(-1);
        try {
            return ProtoMessage.parse(value instanceof Uint8Array ? value : new Uint8Array());
        } catch {
            return new ProtoMessage(new Map());
        }
    }
}
