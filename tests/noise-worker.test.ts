import { expect, it } from 'vitest';
import fixture from './fixtures/noise-python.json';
import { x25519 } from '@noble/curves/ed25519';
import { NoiseXX } from '../src/noise';
import { fields, getBytes, getNumber, join, bytesField, numberField } from '../src/wire';
const unhex = (value: string) => Uint8Array.from(value.match(/../g)!, (pair) => parseInt(pair, 16));
const hex = (value: Uint8Array) => Array.from(value, (byte) => byte.toString(16).padStart(2, '0')).join('');
async function fixturePair(value: number) {
 const raw = new Uint8Array(32).fill(value);
 const pub = x25519.getPublicKey(raw);
 const encode = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replaceAll('+','-').replaceAll('/','_').replace(/=+$/, '');
 const privateKey = await crypto.subtle.importKey('jwk', {kty:'OKP', crv:'X25519', x:encode(pub), d:encode(raw)}, 'X25519', false, ['deriveBits']);
 const publicKey = await crypto.subtle.importKey('raw', pub, 'X25519', true, []);
 return {privateKey, publicKey};
}
it('interoperates with Python Noise XX handshake and both directional transport keys', async () => {
 const noise = new NoiseXX(await fixturePair(1), await fixturePair(2));
 expect(hex(await noise.first())).toBe(fixture.first);
 expect(hex(await noise.third(unhex(fixture.second)))).toBe(fixture.third);
 expect(hex(await noise.encrypt(new TextEncoder().encode('worker-rpc')))).toBe(fixture.encrypted_request);
 expect(new TextDecoder().decode(await noise.decrypt(unhex(fixture.encrypted_response)))).toBe('muse-response');
});
it('rejects altered handshake ciphertext', async () => {
 const noise = new NoiseXX(await fixturePair(1), await fixturePair(2));
 await noise.first();const second=unhex(fixture.second);second[40]^=1;
 await expect(noise.third(second)).rejects.toThrow();
});
it('encodes and decodes signed 64-bit IDs and bounded protobuf bytes', () => {
 const result=fields(join(numberField(1,-1n),bytesField(4,'payload')));
 expect(getNumber(result,1)).toBe(0xffffffffffffffffn);
 expect(new TextDecoder().decode(getBytes(result,4))).toBe('payload');
 expect(()=>fields(Uint8Array.of(34,100,0))).toThrow();
});

it('fragments outbound Noise RPC payloads exceeding 48 KiB into compliant <=64 KiB frames', async () => {
 const { MuseRpc } = await import('../src/noise');
 const sentFrames: Uint8Array[] = [];
 const fakeFrames = {
   read: async () => new Promise<Uint8Array>(() => {}),
   close: () => {},
   socket: { send: (buf: ArrayBuffer) => { sentFrames.push(new Uint8Array(buf)); } },
 };
 const passthroughNoise = { encrypt: async (d: Uint8Array) => d, decrypt: async (d: Uint8Array) => d };
 const rpc = new (MuseRpc as unknown as new (f: unknown, n: unknown) => { open: (p: string, s: number, m: string, b: unknown) => Promise<number> })(fakeFrames, passthroughNoise);
 const largeImageB64 = 'A'.repeat(120 * 1024);
 await rpc.open('/chat/stream', 0, 'POST', { items: [{ type: 'image', data_base64: largeImageB64 }] });
 expect(sentFrames.length).toBeGreaterThanOrEqual(3);
 for (const f of sentFrames) expect(f.length).toBeLessThan(65535);
 const decoded = sentFrames.map((f) => fields(f));
 const total = Number(getNumber(decoded[0], 3));
 expect(total).toBe(sentFrames.length);
 expect(decoded.map((d, i) => Number(getNumber(d, 2)) === i).every(Boolean)).toBe(true);
 const reassembled = join(...decoded.map((d) => getBytes(d, 4)));
 expect(new TextDecoder().decode(reassembled)).toContain(largeImageB64);
});

it('keeps Gadget ACK replies bound to their own streams even when two sends finish in reverse ACK order', async () => {
 const { MuseRpc } = await import('../src/noise');
 let deliver!: (data: Uint8Array) => void;
 const fakeFrames = {
   read: () => new Promise<Uint8Array>((resolve) => { deliver = resolve; }),
   close: () => {},
   socket: { send: () => {} },
 };
 const passthroughNoise = { encrypt: async (d: Uint8Array) => d, decrypt: async (d: Uint8Array) => d };
 const rpc = new (MuseRpc as unknown as new (f: unknown, n: unknown) => MuseRpc)(fakeFrames, passthroughNoise);
 const first = rpc.openCall('/chat/stream',0,'POST',{message:'one'});
 const second = rpc.openCall('/chat/stream',0,'POST',{message:'two'});
 const sendAck = (id: number, message: string) => {
   const response = join(numberField(1,200),bytesField(3,JSON.stringify({ok:true,result:{message_id:message}})),numberField(4,1));
   const sf = join(numberField(1,id),bytesField(3,response));
   deliver(bytesField(4,bytesField(1,sf)));
 };
 expect(await first.sent).toBe(1);
 expect(await second.sent).toBe(2);
 sendAck(2,'two');
 await expect(second.response).resolves.toEqual({message_id:'two'});
 sendAck(1,'one');
 await expect(first.response).resolves.toEqual({message_id:'one'});
 rpc.close();
});

it("encodes nested protobuf lengths correctly when a chunk splits a UTF-8 body or a long path", async () => {
  const { MuseRpc } = await import("../src/noise");
  const frames: Uint8Array[] = [];
  const socket = { send: (value: ArrayBuffer) => frames.push(new Uint8Array(value)) };
  const rpc = new (MuseRpc as unknown as new (f: unknown, n: unknown) => MuseRpc)(
    { socket, read: () => new Promise(() => {}), close() {} }, { encrypt: async (data: Uint8Array) => data },
  );
  const decode = (data: Uint8Array) => new TextDecoder("utf-8", { fatal: true }).decode(data);
  for (const path of ["/chat/stream", "/" + "a".repeat(50000)]) {
    frames.length = 0;
    const body = { text: "多字节😊".repeat(20000) };
    const id = await rpc.open(path, 3, "POST", body);
    const envelope = fields(join(...frames.map(frame => getBytes(fields(frame), 4))));
    expect(getNumber(envelope, 1)).toBe(3n);
    const message = fields(getBytes(envelope, 2));
    expect(getNumber(message, 1)).toBe(BigInt(id));
    const request = fields(getBytes(message, 2));
    expect(decode(getBytes(request, 2))).toBe(path);
    expect(JSON.parse(decode(getBytes(request, 4)))).toEqual(body);
    expect(request.get(3)).toHaveLength(2);
  }
  rpc.close();
});
