import { concat, source, utf8 } from './bytes';
import { exportPublicKey, importECDHPublicKey, PUBLIC_KEY_LENGTH } from './keys';

// The handshake is Noise IK (revision 34) with P-256 for DH and AES-256-GCM, which WebCrypto has
// everywhere, and departs from Noise in a few places.
export const PROTOCOL_NAME = 'Noise_IK_P256_AESGCM_SHA256';

// Binds the handshake to this protocol.
export const PROLOGUE = utf8('S.H.I.T. channel');

// Pairing's handshake is IKpsk2: IK, with the offer secret mixed into the second message, so only an end
// that holds the link completes it. Its prologue
// tells it apart from the channel's.
export const PSK_PROTOCOL_NAME = 'Noise_IKpsk2_P256_AESGCM_SHA256';
export const PAIRING_PROLOGUE = utf8('S.H.I.T. pairing');

// A join's handshake is a pairing's, with a share's secret, and a prologue that keeps one from passing for the
// other.
export const JOIN_PROLOGUE = utf8('S.H.I.T. join');

// A handshake's variant: the channel's, or a pairing's or a join's, which take a pre-shared key.
export interface Pattern {
  name: string;
  prologue: Uint8Array;
  psk: boolean;
}

export const CHANNEL_PATTERN: Pattern = { name: PROTOCOL_NAME, prologue: PROLOGUE, psk: false };
export const PAIRING_PATTERN: Pattern = { name: PSK_PROTOCOL_NAME, prologue: PAIRING_PROLOGUE, psk: true };
export const JOIN_PATTERN: Pattern = { name: PSK_PROTOCOL_NAME, prologue: JOIN_PROLOGUE, psk: true };

const TAG_LENGTH = 16;

// The handshake messages were malformed or failed to decrypt, which is also what a device that pinned
// another instance's key gets.
export class HandshakeError extends Error {
  name = 'HandshakeError';
}

// Noise's AESGCM nonce: 32 zero bits, then n big-endian.
function nonce(n: bigint): Uint8Array {
  const b = new Uint8Array(12);
  new DataView(b.buffer).setBigUint64(4, n);
  return b;
}

export function aesKey(raw: Uint8Array): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', source(raw), 'AES-GCM', false, ['encrypt', 'decrypt']);
}

// AES-256-GCM with the tag appended, as Go's AEAD Seal.
export async function seal(key: CryptoKey, n: bigint, plaintext: Uint8Array, ad: Uint8Array): Promise<Uint8Array> {
  const params = { name: 'AES-GCM', iv: source(nonce(n)), additionalData: source(ad) };
  return new Uint8Array(await crypto.subtle.encrypt(params, key, source(plaintext)));
}

// Rejects unless ciphertext is plaintext sealed with key, n and ad.
export async function open(key: CryptoKey, n: bigint, ciphertext: Uint8Array, ad: Uint8Array): Promise<Uint8Array> {
  const params = { name: 'AES-GCM', iv: source(nonce(n)), additionalData: source(ad) };
  return new Uint8Array(await crypto.subtle.decrypt(params, key, source(ciphertext)));
}

async function hmac(key: Uint8Array, data: Uint8Array): Promise<Uint8Array> {
  const k = await crypto.subtle.importKey('raw', source(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', k, source(data)));
}

// Noise's HKDF with two outputs, written with HMAC as Noise defines it: WebCrypto's HKDF would need
// importing Split's empty input key material, which browsers may refuse.
async function hkdf2(ck: Uint8Array, ikm: Uint8Array): Promise<[Uint8Array, Uint8Array]> {
  const temp = await hmac(ck, ikm);
  const out1 = await hmac(temp, Uint8Array.of(1));
  return [out1, await hmac(temp, concat(out1, Uint8Array.of(2)))];
}

// Noise's HKDF with three outputs, which a psk token uses.
async function hkdf3(ck: Uint8Array, ikm: Uint8Array): Promise<[Uint8Array, Uint8Array, Uint8Array]> {
  const temp = await hmac(ck, ikm);
  const out1 = await hmac(temp, Uint8Array.of(1));
  const out2 = await hmac(temp, concat(out1, Uint8Array.of(2)));
  return [out1, out2, await hmac(temp, concat(out2, Uint8Array.of(3)))];
}

// The x-coordinate of the shared point, 32 bytes, as Go's crypto/ecdh returns it.
async function dh(priv: CryptoKey, pub: CryptoKey): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: pub }, priv, 256));
}

// Noise's SymmetricState. Its CipherState's nonce never passes 1 within a handshake, so it can't run
// out.
export class SymmetricState {
  ck: Uint8Array;
  h: Uint8Array;
  private k: CryptoKey | null = null;
  private n = 0n;

  constructor(name = PROTOCOL_NAME) {
    // The protocol names fit in the hash's 32 bytes, so h starts as the name zero-padded.
    this.h = new Uint8Array(32);
    this.h.set(utf8(name));
    this.ck = this.h.slice();
  }

  async mixHash(data: Uint8Array): Promise<void> {
    this.h = new Uint8Array(await crypto.subtle.digest('SHA-256', source(concat(this.h, data))));
  }

  async mixKey(ikm: Uint8Array): Promise<void> {
    const [ck, k] = await hkdf2(this.ck, ikm);
    this.ck = ck;
    this.k = await aesKey(k);
    this.n = 0n;
  }

  async mixDH(priv: CryptoKey, pub: CryptoKey): Promise<void> {
    await this.mixKey(await dh(priv, pub));
  }

  // Noise's MixKeyAndHash, which a psk token calls.
  async mixKeyAndHash(ikm: Uint8Array): Promise<void> {
    const [ck, h, k] = await hkdf3(this.ck, ikm);
    this.ck = ck;
    await this.mixHash(h);
    this.k = await aesKey(k);
    this.n = 0n;
  }

  async encryptAndHash(plaintext: Uint8Array): Promise<Uint8Array> {
    let ct = plaintext;
    if (this.k) {
      ct = await seal(this.k, this.n, plaintext, this.h);
      this.n++;
    }
    await this.mixHash(ct);
    return ct;
  }

  async decryptAndHash(ct: Uint8Array): Promise<Uint8Array> {
    let pt = ct;
    if (this.k) {
      pt = await open(this.k, this.n, ct, this.h);
      this.n++;
    }
    await this.mixHash(ct);
    return pt;
  }

  // The initiator's sending key and the responder's.
  split(): Promise<[Uint8Array, Uint8Array]> {
    return hkdf2(this.ck, new Uint8Array(0));
  }
}

export async function startHandshake(responderStatic: Uint8Array, p: Pattern = CHANNEL_PATTERN): Promise<SymmetricState> {
  const sym = new SymmetricState(p.name);
  await sym.mixHash(p.prologue);
  await sym.mixHash(responderStatic);
  return sym;
}

// The device's side of Noise's HandshakeState for IK, or IKpsk2 with a pre-shared key: it knows the
// instance's static key beforehand.
//
//	<- s
//	...
//	-> e, es, s, ss
//	<- e, ee, se        (IKpsk2: e, ee, se, psk)
export class Initiator {
  private e: CryptoKeyPair | null = null;

  private constructor(
    readonly sym: SymmetricState,
    private readonly s: CryptoKeyPair,
    private readonly rs: CryptoKey,
    private readonly psk: Uint8Array | null,
  ) {}

  // s is the device's static key, rs the instance key it pinned. A pattern that takes a pre-shared key
  // is a pairing's or a join's: rs is the key the link carries and psk its secret.
  static async start(
    s: CryptoKeyPair,
    rs: Uint8Array,
    p: Pattern = CHANNEL_PATTERN,
    psk: Uint8Array | null = null,
  ): Promise<Initiator> {
    if (p.psk !== (psk !== null)) throw new Error(`the ${p.name} pattern takes ${p.psk ? 'a' : 'no'} pre-shared key`);
    if (psk && psk.length !== 32) throw new HandshakeError(`pre-shared key of ${psk.length} bytes, want 32`);
    return new Initiator(await startHandshake(rs, p), s, await importECDHPublicKey(rs), psk);
  }

  // An e token: Noise mixes the key into the cipher key too in a psk handshake.
  private async mixEphemeral(pub: Uint8Array): Promise<void> {
    await this.sym.mixHash(pub);
    if (this.psk) await this.sym.mixKey(pub);
  }

  // -> e, es, s, ss, with payload.
  async writeInitiation(e: CryptoKeyPair, payload: Uint8Array): Promise<Uint8Array> {
    this.e = e;
    const ePub = await exportPublicKey(e.publicKey);
    await this.mixEphemeral(ePub);
    await this.sym.mixDH(e.privateKey, this.rs);
    const s = await this.sym.encryptAndHash(await exportPublicKey(this.s.publicKey));
    await this.sym.mixDH(this.s.privateKey, this.rs);
    return concat(ePub, s, await this.sym.encryptAndHash(payload));
  }

  // Reads <- e, ee, se (and psk), and returns the payload.
  async readResponse(msg: Uint8Array): Promise<Uint8Array> {
    if (!this.e) throw new Error('the initiation was not written');
    if (msg.length < PUBLIC_KEY_LENGTH + TAG_LENGTH) {
      throw new HandshakeError(`response of ${msg.length} bytes`);
    }
    const reRaw = msg.subarray(0, PUBLIC_KEY_LENGTH);
    let re: CryptoKey;
    try {
      re = await importECDHPublicKey(reRaw);
    } catch (err) {
      throw new HandshakeError(`ephemeral key: ${err}`);
    }
    await this.mixEphemeral(reRaw);
    await this.sym.mixDH(this.e.privateKey, re);
    await this.sym.mixDH(this.s.privateKey, re);
    if (this.psk) await this.sym.mixKeyAndHash(this.psk);
    try {
      return await this.sym.decryptAndHash(msg.subarray(PUBLIC_KEY_LENGTH));
    } catch {
      // Also what a device gets from anyone but the holder of the key it pinned.
      throw new HandshakeError('the response failed to decrypt');
    }
  }
}
