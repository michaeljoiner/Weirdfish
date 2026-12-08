// Minimal protobuf (proto2) codec and the Quick Share messages it needs.
// Field numbers come from NearDrop's ProtobufSource (github.com/grishka/NearDrop, Unlicense),
// which copies Google's ukey.proto, securemessage.proto, securegcm.proto,
// offline_wire_formats.proto and wire_format.proto.
//
// A schema is {fieldName: [number, type, repeated?]}. Types: "v" varint as Number (int32, enum,
// bool, uint32), "i64" varint as BigInt (signed int64), "b" bytes (Buffer), "s" string, or a
// nested schema object. Unknown fields are skipped on decode. Encode writes fields in schema
// order and leaves out undefined ones.

const MASK64 = (1n << 64n) - 1n;

function pushVarint(out, big) {
  let v = BigInt.asUintN(64, BigInt(big));
  do {
    let b = Number(v & 0x7fn);
    v >>= 7n;
    if (v) b |= 0x80;
    out.push(b);
  } while (v);
}

function readVarint(buf, pos) {
  let v = 0n, shift = 0n;
  for (;;) {
    if (pos >= buf.length) throw new Error("truncated varint");
    const b = buf[pos++];
    v |= BigInt(b & 0x7f) << shift;
    if (!(b & 0x80)) break;
    shift += 7n;
    if (shift > 63n) throw new Error("varint too long");
  }
  return [v & MASK64, pos];
}

export function encode(schema, obj) {
  const parts = [];
  for (const [name, def] of Object.entries(schema)) {
    const [num, type, rep] = def;
    let val = obj[name];
    if (val === undefined || val === null) continue;
    const list = rep ? val : [val];
    for (const v of list) {
      const head = [];
      if (type === "v" || type === "i64") {
        pushVarint(head, (num << 3) | 0);
        pushVarint(head, typeof v === "boolean" ? (v ? 1 : 0) : v);
        parts.push(Buffer.from(head));
      } else {
        let body;
        if (type === "b") body = Buffer.from(v);
        else if (type === "s") body = Buffer.from(String(v), "utf8");
        else body = encode(type, v);
        pushVarint(head, (num << 3) | 2);
        pushVarint(head, body.length);
        parts.push(Buffer.from(head), body);
      }
    }
  }
  return Buffer.concat(parts);
}

export function decode(schema, buf) {
  const byNum = new Map();
  for (const [name, def] of Object.entries(schema)) byNum.set(def[0], [name, def[1], def[2]]);
  const obj = {};
  let pos = 0;
  while (pos < buf.length) {
    let key;
    [key, pos] = readVarint(buf, pos);
    const num = Number(key >> 3n), wt = Number(key & 7n);
    const f = byNum.get(num);
    let val;
    if (wt === 0) {
      let v;
      [v, pos] = readVarint(buf, pos);
      if (!f) continue;
      val = f[1] === "i64" ? BigInt.asIntN(64, v) : Number(BigInt.asIntN(64, v));
    } else if (wt === 2) {
      let len;
      [len, pos] = readVarint(buf, pos);
      len = Number(len);
      if (pos + len > buf.length) throw new Error("truncated field");
      const raw = buf.subarray(pos, pos + len);
      pos += len;
      if (!f) continue;
      const t = f[1];
      if (t === "b") val = Buffer.from(raw);
      else if (t === "s") val = raw.toString("utf8");
      else if (typeof t === "object") val = decode(t, raw);
      else continue;                       // packed repeated varints: not used by us
    } else if (wt === 1) { pos += 8; continue; }
    else if (wt === 5) { pos += 4; continue; }
    else throw new Error("bad wire type " + wt);
    if (f[2]) (obj[f[0]] ||= []).push(val);
    else obj[f[0]] = val;
  }
  return obj;
}

// ukey.proto
export const Ukey2Message = { type: [1, "v"], data: [2, "b"] };
export const Ukey2Alert = { type: [1, "v"], error: [2, "s"] };
export const CipherCommitment = { cipher: [1, "v"], commitment: [2, "b"] };
export const Ukey2ClientInit = { version: [1, "v"], random: [2, "b"], commitments: [3, CipherCommitment, true], nextProtocol: [4, "s"] };
export const Ukey2ServerInit = { version: [1, "v"], random: [2, "b"], cipher: [3, "v"], publicKey: [4, "b"] };
export const Ukey2ClientFinished = { publicKey: [1, "b"] };
export const UKEY = { ALERT: 1, CLIENT_INIT: 2, SERVER_INIT: 3, CLIENT_FINISH: 4, P256_SHA512: 100 };

// securemessage.proto, securegcm.proto, device_to_device_messages.proto
export const EcP256PublicKey = { x: [1, "b"], y: [2, "b"] };
export const GenericPublicKey = { type: [1, "v"], ec: [2, EcP256PublicKey] };
export const Header = { sigScheme: [1, "v"], encScheme: [2, "v"], verificationKeyId: [3, "b"], decryptionKeyId: [4, "b"], iv: [5, "b"], publicMetadata: [6, "b"] };
export const HeaderAndBody = { header: [1, Header], body: [2, "b"] };
export const SecureMessage = { headerAndBody: [1, "b"], signature: [2, "b"] };
export const GcmMetadata = { type: [1, "v"], version: [2, "v"] };
export const DeviceToDeviceMessage = { message: [1, "b"], seq: [2, "v"] };

// offline_wire_formats.proto (location.nearby.connections)
export const OsInfo = { type: [1, "v"] };
export const ConnectionRequestFrame = { endpointId: [1, "s"], endpointName: [2, "s"], handshakeData: [3, "b"], nonce: [4, "v"], mediums: [5, "v", true], endpointInfo: [6, "b"] };
export const ConnectionResponseFrame = { status: [1, "v"], handshakeData: [2, "b"], response: [3, "v"], osInfo: [4, OsInfo] };
export const PayloadHeader = { id: [1, "i64"], type: [2, "v"], totalSize: [3, "i64"], isSensitive: [4, "v"], fileName: [5, "s"] };
export const PayloadChunk = { flags: [1, "v"], offset: [2, "i64"], body: [3, "b"], index: [4, "v"] };
export const ControlMessage = { event: [1, "v"], offset: [2, "i64"] };
export const PayloadTransferFrame = { packetType: [1, "v"], header: [2, PayloadHeader], chunk: [3, PayloadChunk], control: [4, ControlMessage] };
export const KeepAliveFrame = { ack: [1, "v"], seq: [2, "v"] };
export const DisconnectionFrame = { requestSafe: [1, "v"], ackSafe: [2, "v"] };
export const V1Frame = {
  type: [1, "v"], connectionRequest: [2, ConnectionRequestFrame], connectionResponse: [3, ConnectionResponseFrame],
  payloadTransfer: [4, PayloadTransferFrame], keepAlive: [6, KeepAliveFrame], disconnection: [7, DisconnectionFrame],
};
export const OfflineFrame = { version: [1, "v"], v1: [2, V1Frame] };
export const OFF = { CONNECTION_REQUEST: 1, CONNECTION_RESPONSE: 2, PAYLOAD_TRANSFER: 3, BANDWIDTH_UPGRADE: 4, KEEP_ALIVE: 5, DISCONNECTION: 6 };
export const PAYLOAD = { BYTES: 1, FILE: 2, STREAM: 3, DATA: 1, CONTROL: 2, CANCELED: 2 };
export const MEDIUM_WIFI_LAN = 5;
export const OS_LINUX = 100;

// wire_format.proto (sharing.nearby)
export const FileMetadata = { name: [1, "s"], type: [2, "v"], payloadId: [3, "i64"], size: [4, "i64"], mimeType: [5, "s"], id: [6, "i64"] };
export const TextMetadata = { title: [2, "s"], type: [3, "v"], payloadId: [4, "i64"], size: [5, "i64"], id: [6, "i64"] };
export const WifiCredentialsMetadata = { ssid: [2, "s"], securityType: [3, "v"], payloadId: [4, "i64"], id: [5, "i64"] };
export const IntroductionFrame = { files: [1, FileMetadata, true], texts: [2, TextMetadata, true], wifi: [4, WifiCredentialsMetadata, true] };
export const ShareResponseFrame = { status: [1, "v"] };
export const PairedKeyEncryptionFrame = { signedData: [1, "b"], secretIdHash: [2, "b"], optionalSignedData: [3, "b"], qrCodeHandshakeData: [4, "b"] };
export const PairedKeyResultFrame = { status: [1, "v"], osType: [2, "v"] };
export const ShareV1Frame = {
  type: [1, "v"], introduction: [2, IntroductionFrame], response: [3, ShareResponseFrame],
  pairedKeyEncryption: [4, PairedKeyEncryptionFrame], pairedKeyResult: [5, PairedKeyResultFrame],
};
export const ShareFrame = { version: [1, "v"], v1: [2, ShareV1Frame] };
export const SHARE = { INTRODUCTION: 1, RESPONSE: 2, PAIRED_KEY_ENCRYPTION: 3, PAIRED_KEY_RESULT: 4, CANCEL: 6 };
export const STATUS = { UNKNOWN: 0, ACCEPT: 1, REJECT: 2, NOT_ENOUGH_SPACE: 3, UNSUPPORTED: 4, TIMED_OUT: 5 };
export const FILE_TYPE = { UNKNOWN: 0, IMAGE: 1, VIDEO: 2, APP: 3, AUDIO: 4, DOCUMENT: 5 };
export const TEXT_TYPE = { UNKNOWN: 0, TEXT: 1, URL: 2, ADDRESS: 3, PHONE: 4 };
