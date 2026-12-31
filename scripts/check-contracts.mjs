import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import SwaggerParser from "@apidevtools/swagger-parser";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const contractsRoot = path.join(repoRoot, "contracts");

async function readJson(relativePath) {
  return JSON.parse(
    await readFile(path.join(contractsRoot, relativePath), "utf8"),
  );
}

function assertValid(validate, value, label) {
  if (!validate(value)) {
    throw new Error(`${label}: ${JSON.stringify(validate.errors, null, 2)}`);
  }
}

const openApi = await SwaggerParser.validate(
  path.join(contractsRoot, "openapi.yaml"),
);
console.log("[ok] OpenAPI contract");

const publicInviteSchema = openApi.components.schemas.PublicInviteCreated;
const redeemInviteSchema = openApi.components.schemas.RedeemPublicInviteRequest;
assert.equal(
  openApi.components.securitySchemes.accountSessionCookie.name,
  "wt_account",
  "Planned Internet mode must keep account and LAN room cookies separate",
);
const publicLiveKitToken =
  openApi.paths["/api/v2/public-rooms/{publicRoomId}/livekit-token"].post;
const publicConnectionTelemetry =
  openApi.paths["/api/v2/public-rooms/{publicRoomId}/connection-telemetry"]
    .post;
assert.deepEqual(
  publicConnectionTelemetry.security,
  [{ accountSessionCookie: [] }, { deviceSessionBearer: [] }],
  "Internet telemetry must require an account cookie or device Bearer",
);
assert.equal(
  publicConnectionTelemetry["x-implementation-status"],
  "implemented",
);
assert.equal(
  publicLiveKitToken["x-implementation-status"],
  "implemented",
  "Public LiveKit token must be marked implemented after SPS-720",
);
assert.deepEqual(
  publicLiveKitToken.security,
  [{ accountSessionCookie: [] }, { deviceSessionBearer: [] }],
  "Public LiveKit token must accept account cookie or desktop device Bearer",
);
assert.equal(
  openApi.components.securitySchemes.deviceSessionBearer?.scheme,
  "bearer",
  "Desktop device sessions must use HTTP Bearer, not a cookie on loopback",
);
const publicTokenSchema =
  publicLiveKitToken.responses["200"].content["application/json"].schema;
assert.equal(
  publicTokenSchema.properties.roomName.pattern,
  "^[A-Za-z0-9_-]{43}$",
  "Public LiveKit token must use opaque roomName, not LAN RoomId",
);
assert.equal(
  publicTokenSchema.properties.liveKitUrl.pattern,
  "^wss://",
  "Public LiveKit token must require an explicit wss:// browser URL",
);
assert.equal(
  openApi.components.schemas.LiveKitTokenResponse.properties.roomName.pattern,
  "^[A-Za-z0-9_-]{22}$",
  "LAN LiveKitTokenResponse.roomName must stay bound to RoomId",
);
assert.notEqual(
  openApi.components.schemas.LiveKitTokenResponse.properties.roomName.pattern,
  publicTokenSchema.properties.roomName.pattern,
  "Public response must not weaken or reuse the LAN RoomId contract",
);
assert.deepEqual(
  Object.keys(openApi.components.schemas.CreateRoomRequest.properties),
  ["hostDisplayName"],
  "LAN create must stay free of an Internet mode field",
);
assert.equal(
  JSON.stringify(publicLiveKitToken).includes("inviteToken"),
  false,
  "Public LiveKit token contract must not expose inviteToken",
);
assert.equal(
  publicInviteSchema.properties.invitePath.pattern,
  "^/join#invite=[A-Za-z0-9_-]{43}$",
  "Raw invite token must stay in the browser-only URL fragment",
);
assert.equal(
  redeemInviteSchema.properties.inviteToken.writeOnly,
  true,
  "Invite token must be write-only in the redemption request",
);
for (const pathItem of Object.values(openApi.paths)) {
  const parameters = [
    ...(pathItem.parameters ?? []),
    ...Object.values(pathItem).flatMap(
      (operation) => operation.parameters ?? [],
    ),
  ];
  assert.equal(
    parameters.some(
      (parameter) =>
        parameter.name === "inviteToken" &&
        (parameter.in === "path" || parameter.in === "query"),
    ),
    false,
    "Invite token must never appear in an API path or query parameter",
  );
}
const deviceBindingStart = openApi.paths["/api/v2/auth/device-bindings"].post;
assert.equal(
  deviceBindingStart["x-implementation-status"],
  "implemented",
  "Device binding start must be marked implemented after SPS-724",
);
assert.equal(
  openApi.paths["/api/v2/auth/device-bindings/{bindingId}/approve"].post
    .security?.[0]?.accountSessionCookie !== undefined,
  true,
  "Device binding approve must require the account session cookie",
);
assert.equal(
  openApi.components.schemas.ExchangeDeviceBindingRequest.properties.deviceCode
    .writeOnly,
  true,
  "deviceCode must stay write-only in the exchange request",
);
assert.equal(
  openApi.components.schemas.DeviceBindingSession.properties.deviceCredential
    .writeOnly,
  true,
  "deviceCredential must stay write-only in the session response schema",
);
for (const [pathKey, pathItem] of Object.entries(openApi.paths)) {
  if (
    !pathKey.includes("device-binding") &&
    !pathKey.includes("device-sessions")
  ) {
    continue;
  }
  for (const operation of Object.values(pathItem)) {
    if (
      !operation ||
      typeof operation !== "object" ||
      !("parameters" in operation)
    ) {
      continue;
    }
    const parameters = operation.parameters ?? [];
    assert.equal(
      parameters.some(
        (parameter) =>
          ["deviceCode", "deviceCredential", "userCode"].includes(
            parameter.name,
          ) &&
          (parameter.in === "query" || parameter.in === "path"),
      ),
      false,
      `${pathKey} must not place device secrets in path or query`,
    );
  }
}
assert.equal(
  Object.keys(openApi.paths).some(
    (pathKey) => pathKey.startsWith("/api/v1") && pathKey.includes("device"),
  ),
  false,
  "LAN /api/v1 must stay free of device-binding routes",
);
console.log("[ok] Internet access contract privacy invariants");

const [commonSchema, problemSchema, clientEventSchema, serverEventSchema] =
  await Promise.all([
    readJson("schemas/common.schema.json"),
    readJson("schemas/problem-details.schema.json"),
    readJson("schemas/websocket-client-event.schema.json"),
    readJson("schemas/websocket-server-event.schema.json"),
  ]);

const ajv = new Ajv2020({
  allErrors: true,
  strict: true,
  strictTypes: false,
});
addFormats(ajv);
ajv.addSchema(commonSchema);
ajv.addSchema(problemSchema);

const validateProblem = ajv.compile(problemSchema);
const validateClientEvent = ajv.compile(clientEventSchema);
const validateServerEvent = ajv.compile(serverEventSchema);
const validatePublicConnectionTelemetry = ajv.compile(
  openApi.components.schemas.PublicConnectionTelemetryRequest,
);
assertValid(
  validatePublicConnectionTelemetry,
  { type: "RECONNECTING" },
  "Internet connection telemetry event",
);
for (const invalid of [
  {},
  { type: "UNKNOWN" },
  { type: "CONNECTED", roomId: "should-not-be-here" },
  { type: "CONNECTED", detail: "free text" },
]) {
  assert.equal(
    validatePublicConnectionTelemetry(invalid),
    false,
    "Internet telemetry contract must reject identifiers and free text",
  );
}

const [
  problemExample,
  heartbeatExample,
  chatMessageClientExample,
  snapshotExample,
  participantJoinedExample,
  participantOnlineExample,
  participantOfflineExample,
  participantLeftExample,
  roomClosedExample,
  chatMessageServerExample,
  hostDisconnectedExample,
  hostReconnectedExample,
  errorExample,
  unknownServerEvent,
] = await Promise.all([
  readJson("examples/problem-details.json"),
  readJson("examples/client/participant-heartbeat.json"),
  readJson("examples/client/chat-message.json"),
  readJson("examples/server/room-snapshot.json"),
  readJson("examples/server/participant-joined.json"),
  readJson("examples/server/participant-online.json"),
  readJson("examples/server/participant-offline.json"),
  readJson("examples/server/participant-left.json"),
  readJson("examples/server/room-closed.json"),
  readJson("examples/server/chat-message.json"),
  readJson("examples/server/host-disconnected.json"),
  readJson("examples/server/host-reconnected.json"),
  readJson("examples/server/error.json"),
  readJson("examples/server/unknown-event.json"),
]);

assertValid(validateProblem, problemExample, "Problem Details example");
assertValid(validateClientEvent, heartbeatExample, "Client event example");
assertValid(
  validateClientEvent,
  chatMessageClientExample,
  "Client chat message example",
);
assertValid(validateServerEvent, snapshotExample, "Server snapshot example");
assertValid(
  validateServerEvent,
  participantJoinedExample,
  "Server participant joined example",
);
assertValid(
  validateServerEvent,
  participantOnlineExample,
  "Server participant online example",
);
assertValid(
  validateServerEvent,
  participantOfflineExample,
  "Server participant offline example",
);
assertValid(
  validateServerEvent,
  participantLeftExample,
  "Server participant left example",
);
assertValid(
  validateServerEvent,
  roomClosedExample,
  "Server room closed example",
);
assertValid(
  validateServerEvent,
  chatMessageServerExample,
  "Server chat message example",
);
assertValid(
  validateServerEvent,
  hostDisconnectedExample,
  "Server host disconnected example",
);
assertValid(
  validateServerEvent,
  hostReconnectedExample,
  "Server host reconnected example",
);
assertValid(validateServerEvent, errorExample, "Server error example");
assertValid(
  validateServerEvent,
  unknownServerEvent,
  "Unknown server event example",
);

const unknownClientEvent = structuredClone(heartbeatExample);
unknownClientEvent.type = "participant.future.command";
assert.equal(
  validateClientEvent(unknownClientEvent),
  false,
  "Unknown client command must be rejected",
);

const invalidSnapshot = structuredClone(snapshotExample);
invalidSnapshot.payload = {};
assert.equal(
  validateServerEvent(invalidSnapshot),
  false,
  "Known server event with invalid payload must be rejected",
);

console.log("[ok] Problem Details schema and example");
console.log("[ok] WebSocket client event schema and example");
console.log("[ok] WebSocket server event schemas and examples");
console.log("[ok] Forward compatibility and invalid payload checks");

const directInviteSchema = await readJson(
  "schemas/direct-native-invite.schema.json",
);
const directInviteExample = await readJson(
  "examples/direct/invitation-payload.json",
);
const validateDirectInvite = ajv.compile(directInviteSchema);
assert.equal(
  directInviteSchema.properties.roomId.pattern,
  commonSchema.$defs.RoomId.pattern,
  "Native invite keeps the opaque LAN-compatible RoomId shape",
);
const validateDirectHeader = ajv.compile({
  $ref: `${directInviteSchema.$id}#/$defs/protectedHeader`,
});
assertValid(
  validateDirectInvite,
  directInviteExample,
  "Direct native invitation payload",
);
assertValid(
  validateDirectHeader,
  { alg: "EdDSA", typ: "spectemus-direct-invite.v1+jws" },
  "Direct native protected header",
);
for (const invalid of [
  { ...directInviteExample, schemaVersion: 2 },
  { ...directInviteExample, role: "HOST" },
  { ...directInviteExample, guestCapability: "" },
  { ...directInviteExample, hostPublicKey: null },
  { ...directInviteExample, tlsCertificate: "" },
  { ...directInviteExample, tlsCertificate: "A".repeat(1367) },
  { ...directInviteExample, expiresAt: 1.5 },
  { ...directInviteExample, endpoint: { address: "host.example", port: 9443 } },
  { ...directInviteExample, endpoint: { address: "1.1.1.1", port: 0 } },
  { ...directInviteExample, endpoint: { address: "1.1.1.1", port: 65536 } },
  {
    ...directInviteExample,
    endpoint: { address: "1.1.1.1", port: 9443, path: "/api/v1/rooms" },
  },
])
  assert.equal(
    validateDirectInvite(invalid),
    false,
    "Native invite rejects invalid shape and extra authority",
  );
for (const header of [
  { alg: "none", typ: "spectemus-direct-invite.v1+jws" },
  { alg: "HS256", typ: "spectemus-direct-invite.v1+jws" },
  { alg: "EdDSA", typ: "JWT" },
  {
    alg: "EdDSA",
    typ: "spectemus-direct-invite.v1+jws",
    jku: "https://untrusted.invalid/key",
  },
])
  assert.equal(
    validateDirectHeader(header),
    false,
    "Native invite uses one fixed JWS profile",
  );
console.log("[ok] Native direct invitation schema and invalid fixtures");

const directGuestSchema = await readJson(
  "schemas/direct-guest-transport.schema.json",
);
ajv.addSchema(directGuestSchema);
const directSession = await readJson("examples/direct/guest-session.json");
const directRedeem = {
  schemaVersion: 1,
  credential: Object.fromEntries(
    ["roomId", "inviteId", "guestCapability", "expiresAt"].map((key) => [
      key,
      directInviteExample[key],
    ]),
  ),
};
const directGrant = { ...directSession, bearer: "A".repeat(43) };
for (const [name, valid, invalid] of [
  ["redeem", directRedeem, { ...directRedeem, role: "HOST" }],
  ["grant", directGrant, { ...directGrant, bearer: "bad" }],
  [
    "session",
    directSession,
    { ...directSession, member: { ...directSession.member, role: "HOST" } },
  ],
]) {
  const validate = ajv.compile({
    $ref: `${directGuestSchema.$id}#/$defs/${name}`,
  });
  assertValid(validate, valid, `Direct guest ${name}`);
  assert.equal(validate(invalid), false);
  assert.equal(validate({ ...valid, schemaVersion: 2 }), false);
}
assert.deepEqual(openApi.paths["/api/v1/direct/session"].get.security, [
  { directGuestBearer: [] },
]);
assert.equal(
  openApi.paths["/api/v1/direct/invite-redemptions"].post[
    "x-implementation-status"
  ],
  "native-library",
);
console.log("[ok] Direct native guest transport contracts");

const probe = await readJson("examples/direct/p2p-probe.json");
const validateProbe = ajv.compile(
  await readJson("schemas/p2p-probe.schema.json"),
);
assertValid(validateProbe, probe, "P2P probe");
assertValid(validateProbe, { ...probe, type: "ack" }, "P2P acknowledgement");
for (const invalid of [
  { ...probe, schemaVersion: 2 },
  { ...probe, type: "media" },
  { ...probe, nonce: "a".repeat(31) },
  { ...probe, nonce: "g".repeat(32) },
  { ...probe, url: "turn:untrusted.invalid" },
  { ...probe, path: "video.mp4" },
  { ...probe, role: "HOST" },
])
  assert.equal(validateProbe(invalid), false);
console.log("[ok] Direct P2P probe schema and invalid fixtures");

const validateChat = ajv.compile(
  await readJson("schemas/p2p-chat.schema.json"),
);
for (const text of ["Привет!", "я".repeat(500)])
  assertValid(validateChat, text, "P2P chat");
for (const invalid of ["", "   ", "a".repeat(501), "test\n", { message: "no" }])
  assert.equal(validateChat(invalid), false);
const p2pSchema = await readJson("schemas/p2p-invite.schema.json");
const p2pFixture = await readJson("examples/direct/p2p-invite.json");
const validateP2p = ajv.compile(p2pSchema);
const validateP2pHeader = ajv.compile({
  $ref: p2pSchema.$id + "#/$defs/protectedHeader",
});
const header = { alg: "EdDSA", typ: "spectemus-p2p-invite.v1+jws" };
assertValid(validateP2pHeader, header, "P2P protected header");
for (const extra of [
  { alg: "none" },
  { typ: "spectemus-direct-invite.v1+jws" },
  { kid: "other" },
])
  assert.equal(validateP2pHeader({ ...header, ...extra }), false);
assertValid(validateP2p, p2pFixture, "P2P invite");
assertValid(validateP2p, { ...p2pFixture, mediaVersion: 7 }, "P2P RC4 invite");
assertValid(validateP2p, { ...p2pFixture, mediaVersion: 6 }, "P2P VP8 preview");
assertValid(validateP2p, { ...p2pFixture, mediaVersion: 5 }, "P2P RC3 invite");
assertValid(validateP2p, { ...p2pFixture, mediaVersion: 4 }, "P2P room invite");
for (const extra of [
  { mediaVersion: 8 },
  { mediaVersion: 3 },
  { mediaVersion: "4" },
  { schemaVersion: 2 },
  { guestCapability: "" },
  { roomId: null },
  { inviteId: "a".repeat(23) },
  { hostPublicKey: "bad" },
  { issuedAt: 0 },
  { expiresAt: 1.5 },
  { role: "HOST" },
  { endpoint: "host.invalid" },
  { signal: ["wss://untrusted.invalid"] },
  { port: 443 },
  { iceServers: ["turn:untrusted.invalid"] },
  { path: "film.mp4" },
])
  assert.equal(validateP2p({ ...p2pFixture, ...extra }), false);
console.log("[ok] P2P invitation and invalid fixtures");

const admission = ajv.compile(
  await readJson("schemas/p2p-admission.schema.json"),
);
const frames = await readJson("examples/direct/p2p-admission.json");
for (const frame of frames) {
  assertValid(admission, frame, "P2P admission");
  for (const extra of [
    { type: "media" },
    { schemaVersion: 2 },
    { role: "host" },
    { url: "wss://untrusted.invalid" },
  ])
    assert.equal(admission({ ...frame, ...extra }), false);
}
for (const [i, extra] of [
  [0, { signature: "" }],
  [1, { name: "\n" }],
  [1, { name: "a".repeat(33) }],
  [2, { accepted: 1 }],
  [3, { proof: null }],
  [4, { nonce: "" }],
  [5, { proof: "bad" }],
  [6, { nonce: frames[4].nonce }],
  [7, { proof: null }],
  [8, { nonce: frames[4].nonce }],
])
  assert.equal(admission({ ...frames[i], ...extra }), false);
console.log("[ok] P2P admission v1");

const video = await import("../desktop/src/main/p2p-video-packet.mjs");
const binary = await readJson("examples/direct/p2p-video.json");
for (const [kind, seq, key] of [
  [video.DATA, 0, "data"],
  [video.END, 1, "end"],
  [video.ACK, 0, "ack"],
  [video.ACK, 2, "played"],
]) {
  const bytes = Uint8Array.from(binary[key]);
  const frame = video.readPacket(bytes);
  assert.equal(frame.kind, kind);
  assert.equal(frame.seq, seq);
  if (kind === video.ACK) {
    assert.deepEqual(video.receipt(seq, key === "played" ? 1 : 0), bytes);
    assert.equal(video.readPacket(bytes.slice(0, 8)), null);
    assert.equal(video.readPacket(bytes.with(11, seq + 2)), null);
  }
  assert.deepEqual(video.packet(kind, seq, frame.payload), bytes);
  for (const [offset, value] of [
    [0, 0],
    [1, 1],
    [2, 2],
    [2, 4],
    [2, 1],
    [3, 4],
    [4, 255],
  ]) {
    const invalid = bytes.slice();
    invalid[offset] = value;
    assert.equal(video.readPacket(invalid), null);
  }
}
assert.equal(video.MAX_PAYLOAD, 49152);
assert.equal(video.WINDOW_BYTES, 3145728);
assert.equal(video.WINDOW_PARTS, 192);
assert.equal(video.WINDOW_MS, 30000);
assert.equal(video.MAX_PARTS, 23040);
console.log("[ok] P2P video v3 binary frames");
