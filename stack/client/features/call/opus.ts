// Opus codec adapter (wraps npm:libopus-wasm).
// Optional — only imported when client.call.useDefaultOpus() is called.
import type { ChannelCount, SampleRate } from "libopus-wasm";
import type { AudioDecoder, AudioEncoder, CodecFactory, PcmFrame } from "./audio.ts";

const OPUS_BANDWIDTH = {
  narrowband: "Narrowband",
  mediumband: "Mediumband",
  wideband: "Wideband",
  superwideband: "Superwideband",
  fullband: "Fullband",
} as const;
const OPUS_SIGNAL = {
  auto: "Auto",
  voice: "Voice",
  music: "Music",
} as const;

/** Returns a CodecFactory backed by libopus-wasm (WASM Opus). */
export async function opusCodecFactory(): Promise<CodecFactory> {
  const opus = await import("libopus-wasm");
  await opus.loadLibopus();
  return {
    async newEncoder({
      sampleRate,
      channels,
      bitrate,
      frameDurationMs,
      bandwidth,
      signal,
      vbr,
    }): Promise<AudioEncoder> {
      const samplesPerChannel = Math.floor((sampleRate * (frameDurationMs ?? 20)) / 1000);
      const enc = await opus.createEncoder({
        sampleRate: sampleRate as SampleRate,
        channels: channels as ChannelCount,
        application: opus.Application.Voip,
        frameSize: samplesPerChannel,
        bitrate: bitrate ?? "auto",
        signal: signal ? opus.Signal[OPUS_SIGNAL[signal]] : undefined,
        vbr,
      });
      if (bandwidth) {
        enc.encoderCtl(opus.EncoderCtl.SetBandwidth, opus.Bandwidth[OPUS_BANDWIDTH[bandwidth]]);
      }
      const frameSamples = samplesPerChannel * channels;
      return {
        encode(f: PcmFrame): Uint8Array | null {
          if (f.samples.length < frameSamples) return null;
          return enc.encode(f.samples.subarray(0, frameSamples));
        },
        close() {
          enc.free();
        },
      };
    },
    async newDecoder({ sampleRate, channels }): Promise<AudioDecoder> {
      const dec = await opus.createDecoder({
        sampleRate: sampleRate as SampleRate,
        channels: channels as ChannelCount,
      });
      return {
        decode(packet: Uint8Array): PcmFrame {
          // 空のパケットは欠落とみなし、60 ms 分を補う
          const samples = packet.length
            ? dec.decode(packet)
            : dec.decodePacketLoss((sampleRate * 60) / 1000);
          return { samples, sampleRate, channels };
        },
        close() {
          dec.free();
        },
      };
    },
  };
}
