import { describe, expect, test } from "bun:test";
import { generateKeyPair } from "curve25519-js";
import { decryptLetterSealingMessage, encryptLetterSealingMessage } from "./letterSealing.js";

const MY_MID = "u-self00000000000000000000000000000";
const PEER_MID = "u-peer00000000000000000000000000000";

type KeyMaterial = { privKey: string; pubKey: string; keyId: number };

function makePair(keyId: number): KeyMaterial & { privBuf: Buffer; pubBuf: Buffer } {
  const seed = new Uint8Array(32).map((_, i) => (keyId + i * 13 + 1) % 256);
  const pair = generateKeyPair(seed);
  return {
    keyId,
    privBuf: Buffer.from(pair.private),
    pubBuf: Buffer.from(pair.public),
    privKey: Buffer.from(pair.private).toString("base64"),
    pubKey: Buffer.from(pair.public).toString("base64"),
  };
}

/** letterSealing.ts が依存する最小限の BaseClient スタブ */
function makeClient(opts: {
  myMid?: string;
  selfKeys: KeyMaterial[]; // keyId -> SelfKeyData として storage に入れる
  ownServerKeys: unknown[]; // getE2EEPublicKeys の戻り値 (named or 数値 field)
  peerPub?: { mid: string; keyId: number; keyData: Uint8Array }; // getE2EEPublicKey
}) {
  const myMid = opts.myMid ?? MY_MID;
  const latest = opts.selfKeys[opts.selfKeys.length - 1]!;
  const byKeyId = new Map(opts.selfKeys.map((k) => [k.keyId, k]));
  const calls: { negotiate: number; getE2EEPublicKeys: number } = {
    negotiate: 0,
    getE2EEPublicKeys: 0,
  };
  const client = {
    profile: { mid: myMid },
    storage: {
      get(k: string) {
        const m = k.match(/^e2eeKeys:(.+)$/);
        if (!m) return Promise.resolve(null);
        const id = m[1];
        if (id === myMid) {
          return Promise.resolve(
            JSON.stringify({ privKey: latest.privKey, pubKey: latest.pubKey, keyId: latest.keyId }),
          );
        }
        const found = byKeyId.get(Number(id));
        if (!found) return Promise.resolve(null);
        return Promise.resolve(
          JSON.stringify({ privKey: found.privKey, pubKey: found.pubKey, keyId: found.keyId }),
        );
      },
      set() {
        return Promise.resolve();
      },
    },
    talk: {
      negotiateE2EEPublicKey() {
        calls.negotiate++;
        return Promise.resolve({
          specVersion: 2,
          publicKey: opts.peerPub
            ? { keyId: opts.peerPub.keyId, keyData: opts.peerPub.keyData }
            : null,
        });
      },
      getE2EEPublicKeys() {
        calls.getE2EEPublicKeys++;
        return Promise.resolve(opts.ownServerKeys);
      },
      getE2EEPublicKey(p: { mid: string; keyId: number }) {
        if (opts.peerPub && p.mid === opts.peerPub.mid && p.keyId === opts.peerPub.keyId) {
          return Promise.resolve({ keyId: p.keyId, keyData: opts.peerPub.keyData });
        }
        // 自分宛コピー復号時は自分の公開鍵を返す
        const own = opts.ownServerKeys.find((k) => (k as { keyId?: number }).keyId === p.keyId) as
          | { keyId: number; keyData: Uint8Array }
          | undefined;
        if (p.mid === myMid && own)
          return Promise.resolve({ keyId: own.keyId, keyData: own.keyData });
        throw new Error(`no key ${p.mid}:${p.keyId}`);
      },
    },
    getToType() {
      return 0;
    },
    log() {},
  };
  return { client: client as never, calls };
}

describe("encryptLetterSealingMessage", () => {
  test("相手向けタプル + 自分の他端末向けタプルを chunks に連結する", async () => {
    const sender = makePair(10);
    const iphone = makePair(11); // 自分の iPhone の公開鍵（秘密鍵は Vyline に無い）
    const peer = makePair(20);
    const { client } = makeClient({
      selfKeys: [sender],
      ownServerKeys: [
        { keyId: sender.keyId, keyData: sender.pubBuf },
        { keyId: iphone.keyId, keyData: iphone.pubBuf },
      ],
      peerPub: { mid: PEER_MID, keyId: peer.keyId, keyData: peer.pubBuf },
    });

    const env = await encryptLetterSealingMessage(client, {
      to: PEER_MID,
      from: MY_MID,
      contentType: 0,
      payload: { text: "hello" },
    });

    expect(env.chunks.length).toBe(10);
    // tuple2: senderKeyId = 送信端末, receiverKeyId = iPhone の keyId
    expect(env.chunks[8]?.readInt32BE(0)).toBe(sender.keyId);
    expect(env.chunks[9]?.readInt32BE(0)).toBe(iphone.keyId);
  });

  test("getE2EEPublicKeys が数値 field でも他端末コピーを付ける", async () => {
    const sender = makePair(10);
    const iphone = makePair(11);
    const peer = makePair(20);
    const { client } = makeClient({
      selfKeys: [sender],
      // thrift 数値 field 形式 ("2"=keyId, "4"=keyData)
      ownServerKeys: [
        { 2: sender.keyId, 4: sender.pubBuf },
        { 2: iphone.keyId, 4: iphone.pubBuf },
      ],
      peerPub: { mid: PEER_MID, keyId: peer.keyId, keyData: peer.pubBuf },
    });
    const env = await encryptLetterSealingMessage(client, {
      to: PEER_MID,
      from: MY_MID,
      contentType: 0,
      payload: { text: "hello" },
    });
    expect(env.chunks.length).toBe(10);
    expect(env.chunks[9]?.readInt32BE(0)).toBe(iphone.keyId);
  });

  test("keyData が文字列形式 (UTF-8/base64) でも他端末コピーを付ける", async () => {
    const sender = makePair(10);
    // UTF-8 として有効なバイト列の公開鍵 (thrift が文字列化するケース)
    const iphonePubUtf8 = Buffer.from("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
    const ipad = makePair(12); // base64 文字列で返るケース
    const peer = makePair(20);
    const { client } = makeClient({
      selfKeys: [sender],
      ownServerKeys: [
        { keyId: sender.keyId, keyData: sender.pubBuf },
        { keyId: 11, keyData: iphonePubUtf8.toString("utf8") },
        { keyId: ipad.keyId, keyData: ipad.pubKey },
      ],
      peerPub: { mid: PEER_MID, keyId: peer.keyId, keyData: peer.pubBuf },
    });
    const env = await encryptLetterSealingMessage(client, {
      to: PEER_MID,
      from: MY_MID,
      contentType: 0,
      payload: { text: "hello" },
    });
    expect(env.chunks.length).toBe(15);
    expect(env.chunks[9]?.readInt32BE(0)).toBe(11);
    expect(env.chunks[14]?.readInt32BE(0)).toBe(ipad.keyId);

    // base64 文字列で届いた公開鍵でも、その端末は自分宛コピーを復号できる
    const { client: ipadClient } = makeClient({
      selfKeys: [ipad],
      ownServerKeys: [
        { keyId: sender.keyId, keyData: sender.pubBuf },
        { keyId: ipad.keyId, keyData: ipad.pubBuf },
      ],
    });
    const res = await decryptLetterSealingMessage(ipadClient, {
      to: PEER_MID,
      from: MY_MID,
      isSelf: true,
      chunks: env.chunks,
      contentType: 0,
    });
    expect(res.json).toEqual({ text: "hello" });
  });

  test("他の自分端末が無ければ従来どおり 5 要素のみ", async () => {
    const sender = makePair(10);
    const peer = makePair(20);
    const { client } = makeClient({
      selfKeys: [sender],
      ownServerKeys: [{ keyId: sender.keyId, keyData: sender.pubBuf }],
      peerPub: { mid: PEER_MID, keyId: peer.keyId, keyData: peer.pubBuf },
    });
    const env = await encryptLetterSealingMessage(client, {
      to: PEER_MID,
      from: MY_MID,
      contentType: 0,
      payload: { text: "hello" },
    });
    expect(env.chunks.length).toBe(5);
  });
});

describe("decryptLetterSealingMessage", () => {
  test("送信端末は従来どおり復号できる", async () => {
    const sender = makePair(10);
    const iphone = makePair(11);
    const peer = makePair(20);
    const { client } = makeClient({
      selfKeys: [sender],
      ownServerKeys: [
        { keyId: sender.keyId, keyData: sender.pubBuf },
        { keyId: iphone.keyId, keyData: iphone.pubBuf },
      ],
      peerPub: { mid: PEER_MID, keyId: peer.keyId, keyData: peer.pubBuf },
    });
    const env = await encryptLetterSealingMessage(client, {
      to: PEER_MID,
      from: MY_MID,
      contentType: 0,
      payload: { text: "hello" },
    });
    const res = await decryptLetterSealingMessage(client, {
      to: PEER_MID,
      from: MY_MID,
      isSelf: true,
      chunks: env.chunks,
      contentType: 0,
    });
    expect(res.json).toEqual({ text: "hello" });
  });

  test("自分の他端末 (iPhone 側) が自分宛コピーのタプルで復号できる", async () => {
    const sender = makePair(10); // PC(Vyline) の鍵 — iPhone 側は公開鍵のみ知る
    const iphone = makePair(11);
    const peer = makePair(20);
    // 送信側: PC + iPhone の両方の公開鍵を持つ
    const { client: sendClient } = makeClient({
      selfKeys: [sender],
      ownServerKeys: [
        { keyId: sender.keyId, keyData: sender.pubBuf },
        { keyId: iphone.keyId, keyData: iphone.pubBuf },
      ],
      peerPub: { mid: PEER_MID, keyId: peer.keyId, keyData: peer.pubBuf },
    });
    const env = await encryptLetterSealingMessage(sendClient, {
      to: PEER_MID,
      from: MY_MID,
      contentType: 0,
      payload: { text: "hello" },
    });

    // 受信側: iPhone だけの秘密鍵を持つ端末（sender の秘密鍵は無い）
    const { client: iphoneClient } = makeClient({
      selfKeys: [iphone],
      ownServerKeys: [
        { keyId: sender.keyId, keyData: sender.pubBuf },
        { keyId: iphone.keyId, keyData: iphone.pubBuf },
      ],
    });
    const res = await decryptLetterSealingMessage(iphoneClient, {
      to: PEER_MID,
      from: MY_MID,
      isSelf: true,
      chunks: env.chunks,
      contentType: 0,
    });
    expect(res.json).toEqual({ text: "hello" });
  });
});
