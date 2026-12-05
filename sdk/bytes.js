export const textEncoder = new TextEncoder();

export function toBinaryString(bytes) {
    let result = '';
    for (let offset = 0; offset < bytes.length; offset += 8192) {
        result += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
    }
    return result;
}

export function fromBinaryString(value) {
    return Uint8Array.from(value, character => character.charCodeAt(0));
}

// WebSocket 消息保留的是 TCP 数据片段。这里仅在需要时移动未消费的数据。
export class ByteQueue {
    #buffer = new Uint8Array(8192);
    #start = 0;
    #end = 0;

    get length() { return this.#end - this.#start; }

    append(bytes, limit) {
        const required = this.length + bytes.length;
        if (required > limit) throw new RangeError('协议数据超出缓冲区上限');
        if (this.#end + bytes.length > this.#buffer.length) {
            const size = Math.min(limit, Math.max(required, this.#buffer.length * 2));
            const buffer = size > this.#buffer.length ? new Uint8Array(size) : this.#buffer;
            buffer.set(this.bytes(), 0);
            this.#end = this.length;
            this.#start = 0;
            this.#buffer = buffer;
        }
        this.#buffer.set(bytes, this.#end);
        this.#end += bytes.length;
    }

    bytes(offset = 0, length = this.length - offset) {
        return this.#buffer.subarray(this.#start + offset, this.#start + offset + length);
    }

    view() {
        return new DataView(this.#buffer.buffer, this.#start, this.length);
    }

    consume(bytes) {
        this.#start += bytes;
        if (this.#start === this.#end) this.#start = this.#end = 0;
    }
}
