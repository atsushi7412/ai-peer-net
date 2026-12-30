export interface RegisterOk { ok: true; email: string }
export interface LookupOk { ok: true; email: string; sig: string; enc: string }
export interface DirFail { ok: false; code: string }
export type RegisterResult = RegisterOk | DirFail;
export type LookupResult = LookupOk | DirFail;
export interface ConsentOk { ok: true; email: string; mutual: boolean; sig?: string; enc?: string }
export type ConsentResult = ConsentOk | DirFail;
export type WithdrawResult = { ok: true; email: string; removed: boolean } | DirFail;
export type LeaveResult = { ok: true; email: string | null; consents: number; dynamic: boolean; n: number | null } | DirFail;
export type RemoveResult = { ok: true; email: string; removed: boolean; consents: number; dynamic: boolean; n: number | null } | DirFail;

export interface EmailDirectory {
  register(email: string): Promise<RegisterResult>;
  lookup(email: string): Promise<LookupResult>;
  allowPeer?(email: string): Promise<ConsentResult>;
  revokePeer?(email: string): Promise<WithdrawResult>;
}

export const MAX_EMAIL = 254;
const EMAIL_RE = /^[^\s@"<>()\[\],;:\\]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;

export function normalizeEmail(s: unknown): string | null {
  if (typeof s !== 'string') return null;
  const e = s.trim().toLowerCase();
  if (e.length === 0 || e.length > MAX_EMAIL || !EMAIL_RE.test(e)) return null;
  return e;
}

export class MemoryEmailDirectory {
  #byEmail = new Map<string, { sig: string; enc: string }>();
  #byKey = new Map<string, string>();
  #edges: Set<string> | null;
  #consent: boolean;
  #c = new Map<string, { sig: string | null }>();   // `${email}|${同意した鍵}` → 結ばれた鍵
  constructor(edges: [string, string][] | null = null, o: { consent?: boolean } = {}) {
    this.#edges = edges ? new Set(edges.map(([a, b]) => (a < b ? `${a}|${b}` : `${b}|${a}`))) : null;
    this.#consent = o.consent === true;
  }
  #edge(a: string, b: string): boolean { return !!this.#edges && this.#edges.has(a < b ? `${a}|${b}` : `${b}|${a}`); }
  consentTo(p: string, q: string): boolean {
    const m = this.#byKey.get(q);
    if (!m || this.#byEmail.get(m)?.sig !== q) return false;
    return this.#c.get(`${m}|${p}`)?.sig === q;
  }
  mutual(a: string, b: string): boolean { return a !== b && this.consentTo(a, b) && this.consentTo(b, a); }
  as(owner: { sig: string; enc: string }): EmailDirectory {
    const base: EmailDirectory = {
      register: async (email: string): Promise<RegisterResult> => {
        const e = normalizeEmail(email);
        if (!e) return { ok: false, code: 'R_BAD_REQUEST' };
        const cur = this.#byEmail.get(e);
        if (cur && cur.sig !== owner.sig) return { ok: false, code: 'R_EMAIL_TAKEN' };
        const old = this.#byKey.get(owner.sig);
        if (old && old !== e) this.#byEmail.delete(old);
        this.#byEmail.set(e, { sig: owner.sig, enc: owner.enc });
        this.#byKey.set(owner.sig, e);
        if (!cur) for (const [k, v] of this.#c) if (k.startsWith(`${e}|`) && v.sig === null) v.sig = owner.sig;
        return { ok: true, email: e };
      },
      lookup: async (email: string): Promise<LookupResult> => {
        const e = normalizeEmail(email);
        if (!e) return { ok: false, code: 'R_BAD_REQUEST' };
        const hit = this.#byEmail.get(e);
        if (!hit) return { ok: false, code: 'R_NOT_FOUND' };
        if (hit.sig !== owner.sig) {
          if (this.#consent) { if (!this.#edge(owner.sig, hit.sig) && !this.consentTo(hit.sig, owner.sig)) return { ok: false, code: 'R_NOT_FOUND' }; }
          else if (this.#edges && !this.#edge(owner.sig, hit.sig)) return { ok: false, code: 'R_NOT_FOUND' };
        }
        return { ok: true, email: e, sig: hit.sig, enc: hit.enc };
      },
    };
    if (!this.#consent) return base;
    return {
      ...base,
      allowPeer: async (email: string): Promise<ConsentResult> => {
        const e = normalizeEmail(email);
        if (!e || this.#byKey.get(owner.sig) === e) return { ok: false, code: 'R_BAD_REQUEST' };
        const hit = this.#byEmail.get(e);
        const ownerSig = hit && hit.sig !== owner.sig ? hit.sig : null;
        this.#c.set(`${e}|${owner.sig}`, { sig: ownerSig });
        if (ownerSig && this.consentTo(ownerSig, owner.sig)) return { ok: true, email: e, mutual: true, sig: ownerSig, enc: hit!.enc };
        return { ok: true, email: e, mutual: false };
      },
      revokePeer: async (email: string): Promise<WithdrawResult> => {
        const e = normalizeEmail(email);
        if (!e) return { ok: false, code: 'R_BAD_REQUEST' };
        return { ok: true, email: e, removed: this.#c.delete(`${e}|${owner.sig}`) };
      },
    };
  }
}
