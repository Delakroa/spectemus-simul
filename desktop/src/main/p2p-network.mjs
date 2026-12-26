// Trusted application configuration, never taken from an invitation.
// The local Electron test replaces this module at bundle time.
export const SIGNAL = Object.freeze([
  "wss://bucket.coracle.social",
  "wss://nostr-pub.wellorder.net",
  "wss://relay.primal.net",
  "wss://relay.ditto.pub",
]);
export const STUN = "stun:stun.cloudflare.com:3478";
