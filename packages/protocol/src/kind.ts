import { EnvelopeKind, type EnvelopeKind as EnvelopeKindValue } from "./types.js";

export function isEnvelopeKind(n: number): n is EnvelopeKindValue {
  return (
    n === EnvelopeKind.MLS_APP ||
    n === EnvelopeKind.MLS_COMMIT ||
    n === EnvelopeKind.MLS_WELCOME ||
    n === EnvelopeKind.KEY_BINDING ||
    n === EnvelopeKind.KEY_REVOKE
  );
}
