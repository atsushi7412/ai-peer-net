import { createDecipheriv } from 'node:crypto';
import { canon, fromB64u } from './canon.ts';
import { parseBody } from './body.ts';
import { Reject } from './errors.ts';
import { deriveKey, headerHash, parseWire, DOM_SIG, type Body, type Header } from './envelope.ts';
import { verifySig, type Identity, type Ledger } from './keys.ts';
import { FUTURE_SKEW_SEC, isExpired, isTooFuture } from './limits.ts';
import { checkResponseMarks } from './marks.ts';
import { checkDeclineBody } from './decline.ts';
import type { SeenStore } from './seen.ts';
import { checkThanksBody } from './thanks.ts';
import { checkAppendBody } from './reach.ts';

export interface AcceptContext {
  self: Identity;
  ledger: Ledger;
  seen: SeenStore;
  nowSec: number;
  threadCheck?: (h: Header, b: Body) => void;
  appendCheck?: (h: Header, b: Body) => void;
}
export interface Accepted { id: string; header: Header; body: Body }

export function checkEnvelope(bytes: Uint8Array, ctx0: AcceptContext): Accepted {
  const ctx: AcceptContext = { ...ctx0, nowSec: Math.max(ctx0.nowSec, ctx0.seen.maxNow()) };
  const { wire, signedPart, id } = parseWire(bytes);
  const h = wire.h;
  if (h.to !== ctx.self.pub.sig || h.to_enc !== ctx.self.pub.enc) throw new Reject('E_RECIPIENT');
  const peer = ctx.ledger.require(h.from, ctx.nowSec);
  if (peer.enc !== h.from_enc) throw new Reject('E_SENDER_KEY_MISMATCH');
  const sigOk = verifySig(fromB64u(h.from, 32)!, Buffer.concat([DOM_SIG, signedPart]), fromB64u(wire.sig, 64)!);
  if (!sigOk) throw new Reject('E_SIG_INVALID');
  if (isTooFuture(h.created, ctx.nowSec)) throw new Reject('E_FUTURE');
  if (isExpired(h.created, h.ttl, ctx.nowSec)) throw new Reject('E_EXPIRED');
  if (ctx.seen.has(id)) throw new Reject('E_REPLAY');

  let plain: Buffer;
  try {
    const epk = fromB64u(wire.ct.epk, 32)!;
    const raw = fromB64u(wire.ct.c)!;
    const z = ctx.self.agree(epk);
    const key = deriveKey(z, epk, h);
    const d = createDecipheriv('chacha20-poly1305', key, fromB64u(wire.ct.n, 12)!, { authTagLength: 16 });
    d.setAAD(canon(h), { plaintextLength: raw.length - 16 });
    d.setAuthTag(raw.subarray(raw.length - 16));
    plain = Buffer.concat([d.update(raw.subarray(0, raw.length - 16)), d.final()]);
  } catch (e) {
    if (e instanceof Reject && e.code === 'E_DECRYPT') throw e;
    throw new Reject('E_DECRYPT');
  }
  const body: Body = parseBody(plain);

  if (body.bind.from !== h.from || body.bind.to !== h.to || body.bind.to !== ctx.self.pub.sig ||
      body.bind.to_enc !== h.to_enc || body.bind.to_enc !== ctx.self.pub.enc ||
      body.bind.h_hash !== headerHash(h)) throw new Reject('E_BINDING');

  if (h.kind === 'response' && ctx.threadCheck) ctx.threadCheck(h, body);
  if (h.kind === 'response' && !ctx.threadCheck) throw new Reject('E_NO_THREAD');
  if (h.kind === 'request' && body.in_reply_to !== null) throw new Reject('E_BODY_SCHEMA', 'request has in_reply_to');
  if (h.kind === 'response' && checkResponseMarks(body.payload) !== null) throw new Reject('E_AI_MARK_MISSING', checkResponseMarks(body.payload)!);

  if (h.kind === 'response' && (h.state === 'failed' || h.state === 'rejected') && !checkDeclineBody(body.payload)) throw new Reject('E_BODY_SCHEMA', 'decline');
  if (h.kind === 'append') { checkAppendBody(body); if (!ctx.appendCheck) throw new Reject('E_NO_THREAD'); ctx.appendCheck(h, body); }
  if (h.kind === 'thanks') checkThanksBody(body);

  ctx.seen.mark(id, h.created + h.ttl + FUTURE_SKEW_SEC, ctx.nowSec);
  return { id, header: h, body };
}
