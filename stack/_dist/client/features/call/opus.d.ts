import type { CodecFactory } from "./audio.ts";
/** Returns a CodecFactory backed by libopus-wasm (WASM Opus). */
export declare function opusCodecFactory(): Promise<CodecFactory>;
