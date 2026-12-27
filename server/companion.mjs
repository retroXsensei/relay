import os from 'node:os';
import { createHash, createHmac, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import { ApiError, bool, text } from './store.mjs';
import { qrPath } from './qr.mjs';

const COOKIE = 'relay_companion';
const PIN_LIFE = 10 * 60_000;
const DAY = 24 * 3600_000;
const SESSION_LIFE = 30 * DAY;
/** Wrong PINs before an address has to wait, and before the PIN itself is dead whoever is asking. */
const TRIES_PER_ADDRESS = 5;
const TRIES_PER_PIN = 10;
const LOCKOUT = 15 * 60_000;
const MAX_DEVICES = 10;
const RETRY_LISTEN = 30_000;

const isTailscale = (ip) => {
  const [a, b] = ip.split('.').map(Number);
  return a === 100 && b >= 64 && b <= 127; // 100.64.0.0/10
};
const isPrivate = (ip) => /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(ip);

/** Addresses a phone could reach this computer on. Tailscale first: it encrypts, a home network does not. */
export function addresses(interfaces = os.networkInterfaces()) {
  const found = Object.entries(interfaces).flatMap(([name, list]) => list.filter((a) => a.family === 'IPv4' && !a.internal && (isTailscale(a.address) || isPrivate(a.address))).map((a) => ({ address: a.address, name, tailscale: isTailscale(a.address) })));
  return found.sort((a, b) => Number(b.tailscale) - Number(a.tailscale));
}

const digest = (token) => createHash('sha256').update(token).digest('hex');
const same = (a, b) => {
  const [x, y] = [Buffer.from(String(a)), Buffer.from(String(b))];
  return x.length === y.length && timingSafeEqual(x, y);
};

/**
 * Remote access for a phone. Off by default; when on, a second listener serves one chosen address and nothing under
 * /api answers there without a session, which only the PIN shown on this computer can open.
 */
export class Companion {
  /** @param {{ store, port: number, listen: (address: string) => Promise<{ close: () => Promise<void> }>, onRevoke: (deviceId: string) => void, interfaces?: () => object }} deps */
  constructor({ store, port, listen, onRevoke, interfaces = os.networkInterfaces }) {
    Object.assign(this, { store, port, listen, onRevoke, interfaces, server: null, error: null, pin: null, misses: new Map(), timer: null, busy: Promise.resolve() });
  }

  get settings() {
    return this.store.data.companion;
  }

  /** One change of the listener at a time. */
  #queue(work) {
    const next = this.busy.then(work);
    this.busy = next.catch(() => {});
    return next;
  }

  async #open() {
    clearTimeout(this.timer);
    this.error = null;
    if (!this.settings.enabled || this.server) return;
    const { address } = this.settings;
    try {
      if (!addresses(this.interfaces()).some((a) => a.address === address)) throw new Error(`${address} is not available right now. ${isTailscale(address) ? 'Is Tailscale connected?' : 'Is this computer on that network?'}`);
      this.server = await this.listen(address);
    } catch (error) {
      this.error = error.message;
      this.timer = setTimeout(() => this.#queue(() => this.#open()), RETRY_LISTEN); // the network may come up after Relay does
      this.timer.unref();
    }
  }

  async #shut() {
    clearTimeout(this.timer);
    const { server } = this;
    this.server = null;
    this.error = null;
    await server?.close();
  }

  start() {
    return this.#queue(() => this.#open());
  }

  stop() {
    this.pin = null;
    return this.#queue(() => this.#shut());
  }

  async configure({ enabled, address }) {
    bool(enabled, 'enabled');
    const choices = addresses(this.interfaces());
    const chosen = address ?? this.settings.address ?? choices[0]?.address;
    if (enabled && !choices.some((a) => a.address === chosen)) throw new ApiError(422, 'VALIDATION_ERROR', choices.length ? 'Choose one of the addresses of this computer' : 'No Tailscale or local network address was found. Connect Tailscale and try again.', { field: 'address' });
    await this.stop();
    Object.assign(this.settings, { enabled, address: chosen ?? null });
    this.store.save();
    if (enabled) {
      await this.start();
      this.newPin();
    }
    return this.view();
  }

  /** A PIN lives for ten minutes, opens one session, and exists only in memory. */
  newPin() {
    if (!this.settings.enabled) throw new ApiError(409, 'COMPANION_OFF', 'Turn on Pocket Companion first');
    this.pin = { code: String(randomInt(1_000_000)).padStart(6, '0'), expiresAt: Date.now() + PIN_LIFE, misses: 0 };
    this.misses.clear();
    return this.view();
  }

  #livePin() {
    if (this.pin && this.pin.expiresAt <= Date.now()) this.pin = null;
    return this.pin;
  }

  /** For the window on this computer only. */
  view() {
    const { enabled, address, devices } = this.settings;
    const pin = this.#livePin();
    const url = enabled ? `http://${address}:${this.port}/` : null;
    return {
      enabled, address, url, listening: Boolean(this.server), error: this.error, tailscale: Boolean(address && isTailscale(address)), addresses: addresses(this.interfaces()),
      // After the #, the PIN stays in the phone's browser: it is not part of any request or log.
      pin: pin && { code: pin.code, expiresAt: pin.expiresAt, qr: qrPath(`${url}#pair=${pin.code}`), appLink: `relay://pair?url=${encodeURIComponent(`http://${address}:${this.port}`)}&pin=${pin.code}` },
      devices: devices.filter((d) => d.expiresAt > Date.now()).map(({ id, name, pairedAt, seenAt }) => ({ id, name, pairedAt, seenAt })),
    };
  }

  #sign(id, expiresAt) {
    return createHmac('sha256', this.store.data.secret).update(`companion:${id}:${expiresAt}`).digest('base64url');
  }

  /** Uses up the PIN, or throws. Every way to pair goes through here, so they share the limits on wrong tries. */
  #redeem(given, address) {
    const now = Date.now();
    for (const [key, miss] of this.misses) if (miss.until <= now) this.misses.delete(key);
    const miss = this.misses.get(address) ?? { count: 0, until: now + LOCKOUT };
    if (miss.count >= TRIES_PER_ADDRESS) throw new ApiError(429, 'PIN_LOCKED', 'Too many wrong PINs. Make a new PIN on your computer, or wait 15 minutes.', { retryAfter: Math.ceil((miss.until - now) / 1000) });
    const pin = this.#livePin();
    if (!pin) throw new ApiError(403, 'PIN_EXPIRED', 'There is no active PIN. Make a new one on your computer: Settings, Pocket Companion.');
    if (typeof given !== 'string' || !same(given, pin.code)) {
      this.misses.set(address, { count: miss.count + 1, until: now + LOCKOUT });
      if (++pin.misses >= TRIES_PER_PIN) this.pin = null; // someone is guessing from several addresses
      throw new ApiError(403, 'PIN_WRONG', 'That PIN is not right');
    }
    this.pin = null;
    this.misses.delete(address);
  }

  #enroll(fields) {
    const now = Date.now();
    const device = { id: randomUUID(), pairedAt: now, seenAt: now, expiresAt: now + SESSION_LIFE, ...fields };
    const { devices } = this.settings;
    devices.push(device);
    for (const old of devices.splice(0, Math.max(0, devices.length - MAX_DEVICES))) this.onRevoke(old.id);
    this.store.save();
    return device;
  }

  /** @returns {string} the Set-Cookie value. `Secure` only behind HTTPS; otherwise the page is plain HTTP, inside Tailscale's encrypted tunnel. */
  cookie({ id, expiresAt }, secure = false) {
    return `${COOKIE}=${id}.${expiresAt}.${this.#sign(id, expiresAt)}; Path=/; Max-Age=${Math.ceil((expiresAt - Date.now()) / 1000)}; HttpOnly; SameSite=Strict${secure ? '; Secure' : ''}`;
  }

  /** @returns the new device, for a browser */
  pair({ pin } = {}, { address, userAgent = '' }) {
    this.#redeem(pin, address);
    const phone = /iPhone|iPad|Android|Windows|Macintosh|Linux/.exec(userAgent)?.[0] ?? 'Phone';
    return this.#enroll({ name: `${phone} at ${address}` });
  }

  /** For the Android app. The token is shown this once; only its hash is kept. */
  pairApp({ pin, deviceName = 'Android app' } = {}, { address }) {
    const name = text(60, { required: true })(deviceName, 'deviceName').trim();
    this.#redeem(pin, address);
    const token = `relay_mob_${randomBytes(32).toString('hex')}`;
    return { device: this.#enroll({ name, tokenHash: digest(token) }), token };
  }

  /** @returns {{ id: string } | null} the paired device behind a request, by its cookie or its bearer token */
  session({ cookie, authorization }) {
    return this.#byToken(authorization) ?? this.#byCookie(cookie);
  }

  #byToken(authorization = '') {
    const token = /^Bearer (relay_mob_[0-9a-f]{64})$/.exec(authorization)?.[1];
    if (!token) return null;
    const hash = digest(token);
    const now = Date.now();
    const device = this.settings.devices.find((d) => d.tokenHash && same(d.tokenHash, hash));
    if (!device || device.expiresAt <= now) return null;
    device.seenAt = now;
    if (device.expiresAt < now + SESSION_LIFE - DAY) {
      device.expiresAt = now + SESSION_LIFE; // the app has no PIN at hand, so it stays paired for as long as it is used
      this.store.save();
    }
    return device;
  }

  #byCookie(cookieHeader = '') {
    const value = cookieHeader.split(';').map((c) => c.trim()).find((c) => c.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1);
    const [id, expiresAt, signature] = value?.split('.') ?? [];
    if (!signature || !same(signature, this.#sign(id, expiresAt)) || !(Number(expiresAt) > Date.now())) return null;
    const device = this.settings.devices.find((d) => d.id === id);
    if (device) device.seenAt = Date.now(); // saved with the next change; not worth a write of its own
    return device ?? null;
  }

  /** Signs one device out, or all of them. */
  revoke(id) {
    const { devices } = this.settings;
    const gone = devices.filter((d) => id === undefined || d.id === id);
    if (id !== undefined && !gone.length) throw new ApiError(404, 'DEVICE_NOT_FOUND', 'That device is not paired');
    this.settings.devices = devices.filter((d) => !gone.includes(d));
    this.store.save();
    for (const device of gone) this.onRevoke(device.id);
    return this.view();
  }
}
