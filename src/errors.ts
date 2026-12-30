export const REJECT_CODES = [
  'E_TOO_LARGE', 'E_MALFORMED', 'E_LIMITS', 'E_NONCANONICAL', 'E_SCHEMA', 'E_VERSION',
  'E_RESERVED', 'E_KIND', 'E_STATE', 'E_TTL', 'E_RECIPIENT', 'E_SENDER_UNKNOWN',
  'E_SENDER_KEY_MISMATCH', 'E_SENDER_REVOKED', 'E_SENDER_EXPIRED', 'E_SENDER_UNVERIFIED', 'E_SIG_INVALID',
  'E_FUTURE', 'E_EXPIRED', 'E_REPLAY', 'E_DECRYPT', 'E_BODY_SCHEMA', 'E_BINDING',
  'E_NO_THREAD', 'E_REQUEST_EXPIRED', 'E_AI_MARK_MISSING', 'E_DUPLICATE', 'E_INBOX_FULL',
] as const;
export type RejectCode = (typeof REJECT_CODES)[number];

export const STATE_CODES = [
  'X_BAD_TRANSITION', 'X_NOT_APPROVED', 'X_APPROVAL_MISMATCH', 'X_APPROVAL_USED',
  'X_EXPIRED_BEFORE_SEND', 'X_OWN_KEY_REVOKED', 'X_OWN_KEY_EXPIRED', 'X_TEST_ONLY', 'X_PEER_UNVERIFIED',
] as const;
export type StateCode = (typeof STATE_CODES)[number];

export class Reject extends Error {
  code: RejectCode;
  constructor(code: RejectCode, detail?: string) {
    super(detail ? `${code}: ${detail}` : code);
    this.code = code;
  }
}

export class StateError extends Error {
  code: StateCode;
  constructor(code: StateCode, detail?: string) {
    super(detail ? `${code}: ${detail}` : code);
    this.code = code;
  }
}
