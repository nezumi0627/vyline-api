// @ts-types="thrift-types"
import * as thrift from "thrift";
import { Buffer } from "node:buffer";
import { genHeader, type NestedArray, type ProtocolKey, type Protocols } from "./declares.js";
/* @ts-types="npm:@types/node-int64@^0.4.32" */ import Int64 from "node-int64";
import type { LooseType } from "@vyline/loose-types";

const Thrift = thrift.Thrift;

type Writer = thrift.TCompactProtocol | thrift.TBinaryProtocol;

type WritableValue =
  | undefined
  | null
  | NestedArray
  | string
  | boolean
  | number
  | bigint
  | Buffer
  | [number, Array<LooseType>?]
  | [number, number, object?];

// node-int64 parses a bare string argument as hex, so passing
// `val.toString()` (decimal) silently corrupts the value, e.g.
// 618946633287860670n -> "8946633287860670" on the wire, which makes the
// LINE server reject message IDs (MESSAGE_NOT_FOUND, regression #193).
// Build the 8-byte big-endian two's-complement buffer directly instead of
// round-tripping through a hex string; writeBigInt64BE keeps negative I64
// values correct.
function toWireI64(val: number | bigint): number | Int64 {
  if (typeof val === "number") {
    return val;
  }
  const buf = Buffer.alloc(8);
  buf.writeBigInt64BE(BigInt.asIntN(64, val));
  return new Int64(buf);
}

// JS object keys are always strings, but the wire format needs the declared
// key type (often I32/I64). Coerce strings → numbers for the numeric key
// types so callers can pass plain `Record<number, V>` ergonomically.
function coerceMapKey(keyType: number, key: string): string | number {
  switch (keyType) {
    case Thrift.Type.I32:
    case Thrift.Type.I64:
    case Thrift.Type.I16:
    case Thrift.Type.DOUBLE:
    case Thrift.Type.BYTE:
      return Number(key);
    default:
      return key;
  }
}

export function writeThrift(
  value: NestedArray,
  name: string,
  Protocol: (typeof Protocols)[ProtocolKey],
): Uint8Array {
  const body = writeStructBuffer(value, Protocol);
  const header = genHeader[Protocol == thrift.TBinaryProtocol ? 3 : 4](name);
  const writedBinary = new Uint8Array(header.length + body.length + 1);
  writedBinary.set(header, 0);
  writedBinary.set(body, header.length);
  return writedBinary;
}

export function writeStruct(
  value: NestedArray,
  Protocol: (typeof Protocols)[ProtocolKey],
): Uint8Array {
  return writeStructBuffer(value, Protocol);
}

function writeStructBuffer(
  value: NestedArray,
  Protocol: (typeof Protocols)[ProtocolKey],
): Buffer {
  const chunks: Buffer[] = [];
  // 初期バッファは空にして、コールバックでチャンクを集める
  const buftra = new thrift.TBufferedTransport(Buffer.from([]), function (outBuf?: Buffer) {
    if (!outBuf) return;
    chunks.push(outBuf);
  });
  const myprot = new Protocol(buftra);
  // 空の struct は上位の互換のため何も書かない (STOP すら出さない)
  if (value.length) {
    writeFields(myprot, value);
  }
  myprot.flush();
  buftra.flush();

  if (!chunks.length) {
    return Buffer.from([]);
  }
  const buf = Buffer.concat(chunks);
  // compact ではフィールドが全て省略された struct が STOP 1 バイトだけに
  // なる。フィールドなしと同じ扱いに揃える。
  return buf.length === 1 && buf[0] === 0 ? Buffer.from([]) : buf;
}

function writeFields(output: Writer, value: NestedArray): void {
  output.writeStructBegin("");
  for (let i = 0, L = value.length; i < L; i++) {
    const e = value[i];
    if (e === null || e === undefined) {
      continue;
    }
    writeField(output, e[0], e[1], e[2]);
  }
  output.writeFieldStop();
  output.writeStructEnd();
}

// フィールド位置の書き込み。空の struct/map/list はフィールド自体を省略する
// (thrift の optional フィールド相当の意味論)。未知の型はヘッダを出すと
// wire がずれるので、従来どおりフィールド自体を書かない。
function writeField(output: Writer, ftype: number, fid: number, val: WritableValue): void {
  if (val === undefined || val === null) {
    return;
  }
  switch (ftype) {
    case Thrift.Type.STRUCT: {
      if (!Array.isArray(val)) {
        throw new TypeError(`ftype=${ftype}: value is not struct`);
      }
      if (!val.length) {
        return;
      }
      output.writeFieldBegin("", ftype, fid);
      writeFields(output, val as NestedArray);
      output.writeFieldEnd();
      return;
    }
    case Thrift.Type.MAP: {
      const [keyType, valueType, obj] = val as [number, number, Record<string, LooseType>?];
      if (!obj) {
        return;
      }
      output.writeFieldBegin("", ftype, fid);
      writeMapBody(output, keyType, valueType, obj);
      output.writeFieldEnd();
      return;
    }
    case Thrift.Type.LIST:
    case Thrift.Type.SET: {
      const [elemType, arr] = val as [number, Array<LooseType>?];
      if (!arr) {
        return;
      }
      output.writeFieldBegin("", ftype, fid);
      writeCollectionBody(output, ftype, elemType, arr);
      output.writeFieldEnd();
      return;
    }
    case Thrift.Type.STRING:
    case Thrift.Type.DOUBLE:
    case Thrift.Type.I64:
    case Thrift.Type.I32:
    case Thrift.Type.BOOL:
    case Thrift.Type.BYTE:
    case Thrift.Type.I16:
      output.writeFieldBegin("", ftype, fid);
      writeValue(output, ftype, val);
      output.writeFieldEnd();
      return;
    default:
      // STOP / 未知の型: 従来どおりフィールドごと書かない
      return;
  }
}

// コレクションのキー/要素位置の書き込み。フィールドヘッダは付かない。
// コレクションは件数を先に宣言するため、要素側では空 struct も省略できない
// (省略すると wire がずれる)。null/undefined 要素は従来どおりスキップする。
function writeValue(output: Writer, ftype: number, val: WritableValue): void {
  if (val === undefined || val === null) {
    return;
  }
  switch (ftype) {
    case Thrift.Type.STRING:
      if (val instanceof Buffer) {
        output.writeBinary(val);
      } else {
        if (typeof val !== "string") {
          throw new TypeError(`ftype=${ftype}: value is not string`);
        }
        output.writeString(val.toString());
      }
      break;

    case Thrift.Type.DOUBLE:
      if (typeof val !== "number") {
        throw new TypeError(`ftype=${ftype}: value is not number`);
      }
      output.writeDouble(val);
      break;

    case Thrift.Type.I64:
      if (typeof val !== "number" && typeof val !== "bigint") {
        throw new TypeError(`ftype=${ftype}: value is not number`);
      }
      output.writeI64(toWireI64(val));
      break;

    case Thrift.Type.I32:
      if (typeof val !== "number") {
        throw new TypeError(`ftype=${ftype}: value is not number`);
      }
      output.writeI32(val);
      break;

    case Thrift.Type.I16:
      if (typeof val !== "number") {
        throw new TypeError(`ftype=${ftype}: value is not number`);
      }
      output.writeI16(val);
      break;

    case Thrift.Type.BYTE:
      if (typeof val !== "number") {
        throw new TypeError(`ftype=${ftype}: value is not number`);
      }
      output.writeByte(val);
      break;

    case Thrift.Type.BOOL:
      if (typeof val !== "boolean" && typeof val !== "number") {
        throw new TypeError(`ftype=${ftype}: value is not boolean`);
      }
      output.writeBool(Boolean(val));
      break;

    case Thrift.Type.STRUCT: {
      if (!Array.isArray(val)) {
        throw new TypeError(`ftype=${ftype}: value is not struct`);
      }
      writeFields(output, val as NestedArray);
      break;
    }

    case Thrift.Type.MAP: {
      const [keyType, valueType, obj] = val as [number, number, Record<string, LooseType>];
      writeMapBody(output, keyType, valueType, obj);
      break;
    }

    case Thrift.Type.LIST:
    case Thrift.Type.SET: {
      const [elemType, arr] = val as [number, Array<LooseType>];
      writeCollectionBody(output, ftype, elemType, arr);
      break;
    }

    default:
      break;
  }
}

function writeMapBody(
  output: Writer,
  keyType: number,
  valueType: number,
  obj: Record<string, LooseType>,
): void {
  const keys = Object.keys(obj);
  output.writeMapBegin(keyType, valueType, keys.length);
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    writeValue(output, keyType, coerceMapKey(keyType, k));
    writeValue(output, valueType, obj[k]);
  }
  output.writeMapEnd();
}

function writeCollectionBody(
  output: Writer,
  ftype: number,
  elemType: number,
  arr: Array<LooseType>,
): void {
  if (ftype === Thrift.Type.LIST) {
    output.writeListBegin(elemType, arr.length);
  } else {
    output.writeSetBegin(elemType, arr.length);
  }
  for (let i = 0, L = arr.length; i < L; i++) {
    writeValue(output, elemType, arr[i]);
  }
  if (ftype === Thrift.Type.LIST) {
    output.writeListEnd();
  } else {
    output.writeSetEnd();
  }
}
