import {
  EnvelopeKind,
  type EnvelopeKind as EnvelopeKindValue,
  type OffchainKind,
} from "./types.js";

export function isEnvelopeKind(n: number): n is EnvelopeKindValue {
  return (
    n === EnvelopeKind.MLS_APP ||
    n === EnvelopeKind.MLS_COMMIT ||
    n === EnvelopeKind.MLS_WELCOME ||
    n === EnvelopeKind.KEY_BINDING ||
    n === EnvelopeKind.KEY_REVOKE
  );
}

export function isOffchainKind(n: number): n is OffchainKind {
  return (
    n === EnvelopeKind.MLS_APP || n === EnvelopeKind.MLS_COMMIT || n === EnvelopeKind.MLS_WELCOME
  );
}
