/**
 * Embedded app sessions. Default off until the API, widget, and MLS authenticator ship.
 * Routes stay unregistered while this is false.
 */
export const EMBED_SESSIONS_ENABLED = false;

/**
 * Peer-committed Add of a `/ses:` leaf into an existing thread.
 * Default off: own-device Add is the v1 path. Peer Add ships only if Daniel
 * accepts residual A3 (a revoked session can be added before the revocation
 * reaches the group). This sub-flag stays false even if {@link EMBED_SESSIONS_ENABLED}
 * is later turned on.
 */
export const EMBED_SESSIONS_PEER_ADD_ENABLED = false;
