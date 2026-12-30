# Peer federation: asking questions across Companion memories

> Two Companion Memory boxes exchanging questions over links their owners make with an invite code (see [Linking by invite](#linking-by-invite)), or enter by hand. Discovery through CI-Portal is designed but not wired (see [The shape of it](#the-shape-of-it)).
> Feature flag: **`ask`** — **on** by default since 2026-08-17 (commit `793e618c0`), so the
> local ask/grant GraphQL surface is live out of the box. The *inbound peer* route stays
> dark for Portal-token asks for a separate reason: it also requires `peers.audience`, and 503s
> until an operator binds one. A signed ask from a linked key set (`ck1:`) carries no token and
> needs no audience (see [Linking by invite](#linking-by-invite)): it is served once `ask` is on,
> `peers.memoryEndpoint` is set and the owner has linked that key set, and is a `401` without the
> link. Since key sets, an ask under a `did:key` or `did:keri:D<x>` keyid is refused, and so is
> every request without both signatures. Tracking: [Companion-Memory #1711](https://github.com/companionintelligence/Companion-Memory/issues/1711) → epic #1712.

> **Which tree this describes.** This copy describes `main` (fcb0e9d4); the peer code is the same in Companion Memory v2026.11.26. The tagged releases, v2026.11.19 and v2026.11.26 among them, carry older copies of this file. The invite, per-person key, safety code, key-rotation, unlink, answer-collection and recipient changes (Companion-Memory #3583 and #3586) are in v2026.11.26 and later; v2026.11.19 does not contain them. A date such as "since 2026-11-19" or "Δ 2026-11-19" in this file is the date a change was written, not the date of the v2026.11.19 release. What v2026.11.19 has: asks signed with the box key (`peers.signingKeyJwk`) or a Portal token, links made by hand (the **Link someone new** form), a signed target rebuilt from the full `peers.memoryEndpoint` (Companion-Memory#3542), `did:key` and `did:keri:D<x>` keyids, the Local.Pub lookup and the Trust Tasks door.

Most questions between people are really queries against the other person's memory — *"do you have photos of us?"*, *"do you know anyone at Acme?"*, *"free for lunch Friday?"*. Today those run over the worst possible protocol: interrupt the human, wait, hope they remember, get an unsourced answer.

Peer federation replaces that with:

> **human intent → standardized ask → the other person's Companion → consent gate → truthful, filtered answer**

The human stays in the loop exactly where they add value (consent, redaction) and leaves it where they don't (searching, remembering, compiling). That is what makes automated personal assistants possible without handing an assistant a copy of everyone's data.

---

## The shape of it

```
   Asker's box                 CI-Portal                  Responder's box
  ┌───────────┐            ┌──────────────┐             ┌───────────────┐
  │ Companion │─resolve*──▶│  directory   │             │   Companion   │
  │           │◀endpoint*──│ (phone book) │             │               │
  │           │            └──────────────┘             │               │
  │           │─────── POST /agent/v1/ask ─────────────▶│  consent gate │
  │           │◀────── filtered answer ─────────────────│  run-as-owner │
  └───────────┘                                         └───────────────┘
  * planned: nothing calls the directory today
```

Today nothing calls the directory, and Companion Memory publishes nothing to it. From v2026.11.26 owners link by **invite** ([Linking by invite](#linking-by-invite)), which needs no directory at all. A link can also be entered by hand: the **Link by address instead** form on the `/asks` page (**Link someone new** in v2026.11.19), `ci peers add`, or `createPeerLink`. That form names no key, so the app cannot ask through a link made with it: the other side has nothing to recognise a signed ask by. A hand-made link that does name a `did:key` or `did:keri:D<x>` (`ci peers add --peer-issuer … --peer-subject …`, or `createPeerLink`) is listed as someone you can ask, but the ask is answered only if the other box holds a link for your own `did:key`, which no screen shows outside an invite code. The diagram shows the Portal-directory design. Nor could a box call the directory as it is built: it answers only a signed-in Portal browser session, and the Portal does not accept on `/api/peers` the Portal OAuth access token that `PeerDirectoryService` sends. In a directory entry, only `issuer` and `subject` (the person's Portal user id) are set by the Portal. `memoryEndpoint` and `displayName` are whatever the registrant typed: the Portal checks the URL's shape, not that the registrant controls the host. Never create a peer link from a directory entry without an identity proof served by the endpoint itself.

**In the design, CI-Portal is a phone book, not a social network.** Its directory answers *"who is `@handle`, where does their Companion listen, and what OIDC identity will they present?"*, and offers a search by handle prefix over entries that opted in. It stores **no** relationships, grants, asks, or answers. Those live only on the two boxes involved, so the cloud plane never accumulates the social graph.

## Linking by invite

**From v2026.11.26; key sets from the release after 2026-12-21** (migration `20261221222845_peer_key_sets.sql`; ADR 005 in CI-Hub, `docs/adr/005-post-quantum-identity-keys.md`). The supported way for two people to link their Companions. It needs no Portal, no directory and no token: each person has their own key set, the two boxes check each other's keys, and both links are made by key set.

> **Upgrading from an earlier release is a clean break.** The migration retires every person's Ed25519 key and drops its private half, and withdraws every invite still waiting, because its code names a `did:key`. Links made under a `did:key` or `did:keri:D<x>`, and links that record a single Ed25519 key (`peer_key_jwk`), stay so their owner can see and end them, but nothing is answered or sent over them: an ask over one is refused with a `401` on the receiving side, and the sending side refuses to send. `PeerLinkType.needsRelink` marks them, and the **People I'm linked to** tab tells the owner to link that person again with a new invite code. A `cmi1.` invite code is refused with a message asking for a new one. On 2026-12-21 no such link existed outside development, which is why nothing is migrated.

### Each person has their own key set

`ci.peer_identity_keys` holds one live **key set** per user: one Ed25519 key and one ML-DSA-65 key (RFC 9964, through `@noble/post-quantum`), made the first time they need one (`PeerIdentityService`; a partial unique index keeps it to one under a race). The two 32-byte seeds are stored together in `private_seeds`, encrypted with `AUTH_FIELD_ENCRYPTION_KEY`. Everything a key set signs carries a signature from each key, and every check requires both (`keySet.ts`).

A key set is named by a hash, not by its keys: `ck1:` and the unpadded base64url SHA-256 of, in order, `ed25519`, the raw 32-byte Ed25519 public key, `ml-dsa-65` and the raw 1,952-byte ML-DSA-65 public key, each preceded by its length as a 4-byte big-endian integer. A `did:key` for an ML-DSA key would be about 2.7 kB, too long for an invite code; the hash is 47 characters. Because the id does not spell out the keys, a box learns them from the identity proof and pins them on the link (`peer_links.peer_key_set`) only after they hash to the id it was given.

Every outbound ask and collect is signed with the **sender's** key set ([Message signatures](#message-signatures)), so anyone on the box can link and ask as themselves, and the other box knows which person asked. The box key, `peers.signingKeyJwk`, is not used for asks; it is Ed25519 alone, and it still signs Trust Task responses only.

Back up `AUTH_FIELD_ENCRYPTION_KEY` with the database: the stored seeds cannot be read without it.

### The exchange

```
A (inviter)                                     B (accepts)
createPeerInvite → code {A's address, A's ck1: id, secret, A's name}
                       ── handed over by the people ──▶  acceptPeerInvite(code)
                                                  GET <A>/identity/<A's ck1: id>?challenge=…
                                                  (A's two public keys, hashing to A's id,
                                                   both signing at A's address, right now)
  ◀── POST <A>/invites/accept {secret, B's ck1: id, B's keys, B's address, B's name},
      signed by both of B's keys
check B's keys hash to the signature's keyid, and both signatures verify
check the secret names a live invite (before dialing anything)
GET <B>/identity/<B's ck1: id>?challenge=…
claim the invite once; link B's key set at stranger
  ── {A's ck1: id, A's name} ──────────────────▶  link A's key set at stranger
```

- **The code** (`inviteCode.ts`) is `cmi2.` + base64url JSON, about 300 characters, well under the 2,000 accepted. It is a capability: whoever holds it can link to the inviter once, at `stranger`, for 24 hours. Only a SHA-256 of the secret is stored (`ci.peer_invites`), so the code is shown once and cannot be read back. An owner may have 20 waiting; any can be withdrawn. A failed link on the inviting side gives the invite back.
- **The identity proof** (`GET /agent/v1/identity/<ck1:id>?challenge=<nonce>`, `identityProof.ts`, version 2) carries the two public keys and a signature from each over the id, the box's published `peers.memoryEndpoint` and the caller's challenge. A caller accepts it only if the keys hash to the id it asked about and both signatures verify. It shows the key set is held at that address now, and that the address is the box's own, so nobody can pair someone else's address with their keys. An unknown or retired id is a `404`, which tells the caller only whether a key set it already holds the name of lives here.
- **The signed POSTs** to `/invites/accept`, `/key-rotation` and `/unlink` carry the sender's public keys in the body (`keys`, or `oldKeys` for a rotation), because the receiver may have no link yet to read them from. They count only if they hash to the signature's `keyid`.
- **Handles** are made from the name and never reuse one the owner had before, ended links included.
- **Portal is never involved**, so it never learns who is linked to whom.

### Checking the link: safety codes

An invite proves a box holds a key set, not that the code came from who it seemed to. Each key-set link carries `safetyCode` on `PeerLinkType` (`safetyCode.ts`): twelve digits from SHA-256 over both `ck1:` ids, sorted, so each side computes the same number from its own link, and a swapped code gives different ones. The UI shows it after accepting and on every such link, and tells the owner to compare it on a call or in person.

### New keys, and ending a link

- `rotatePeerKey` retires the caller's key set and makes a new one, then posts `POST /agent/v1/key-rotation` to everyone they are linked to by key set. The request is signed by the **old** key set (the one the other side's link names) and carries the new public keys and a proof signed by **both** new keys; the receiver checks the new keys hash to the new id and moves only the named recipient's link to the new id and keys, keeping its tier, name and grants. `resendPeerKeyRotation` re-sends, signed by the key set retired last, for anyone unreachable the first time. Waiting invites stop working. This is how a link moves to new keys, or to new algorithms, without linking again.
- `revokePeerLink` ends the link here, then, for a key-set link, posts `POST /agent/v1/unlink` (signed, naming the recipient) so the other box ends its link too; `peerNotified` on the payload says whether it was heard (the web page does not show it).
- Both answer the same whether or not a link matched.
- An arriving unlink notice ends the receiving box's link with no prompt to its owner. Ending a link does not remove its grants; adding the person again later ends the old link's grants. Rotation cannot help with a lost key set.
- Invites need `peers.memoryEndpoint` set to an `https` address (the default is empty) and the `ask` flag on. Links made by invite are key-set (`ck1`) links, and the Trust Tasks door admits only `did:keri` links (`TrustTasksService.ts`), so a person linked by invite reaches this box through the HTTP-signed ask route only.

All four exchange routes share the ask surface's gates (`ask` on, `peers.memoryEndpoint` published), have their own rate-limit bucket (20 a minute per named identity), and dial only through `peerEgressFetch`.

### Answers that arrive later

`PeerAnswerCollectionCron` collects open outbound asks every ten minutes (at most 200 a run, 10 per peer link, inside the peer's collect budget), and `collectPeerAnswer(askId)` does it on demand: the **Check for an answer** button on the Sent tab. Both stop looking once the ask has expired (72 hours by default, `ASK_DEFAULT_TTL_HOURS`); the cron runs under the `ask` flag. This closes gap 2 under [What a real operator still cannot do](#what-a-real-operator-still-cannot-do). It needs the other box to be reachable and to accept your signed request.

## The three archetypes

Each is a separate wire shape, so a peer cannot smuggle a retrieval through an availability request. The asker names an **archetype and its constraints** — never a query over the responder's schema — so a peer can't probe storage layout either.

| Question | Archetype | Answer form | What crosses the wire |
|---|---|---|---|
| "Do you know X?" | `relationship` | boolean | yes/no — **no item references** |
| "Have you seen X content?" | `content` | existence | count/summary — **no item references** |
| "Free for lunch Friday at X?" | `availability` | free/busy | **interval boundaries only** |

Shape and vocabulary follow OID4VP/DCQL's "request specific claims, get a selectively-disclosed response" model rather than a datastore query. See [`domains/peers/protocol.ts`](../backend/apps/api/src/domains/peers/protocol.ts).

## Availability, and why it can answer itself

`computeFreeBusy()` ([`domains/peers/availability.ts`](../backend/apps/api/src/domains/peers/availability.ts)) is a pure function with an explicit disclosure contract:

- Output contains **only interval boundaries**. Titles, descriptions, locations, attendees, and event ids never appear.
- Overlapping and adjacent busy blocks are **merged**, which destroys the "how many meetings" signal as well.
- `minMinutes` filters the returned free slots, so *"free for lunch?"* doesn't come back with a useless 5-minute gap.

Because the output is provably free/busy only, an availability ask is **safe to auto-answer under a standing grant** — no human interruption. That is the unlock for agent-to-agent scheduling: two assistants can find a lunch slot without either seeing the other's calendar.

> **That argument is about the SHAPE of one answer, not about a SERIES of them.** Repeated over weeks, auto-answered free/busy is a presence log. At the `family` tier what crosses is the owner's real busy and free intervals. At `trusted` (the `redacted` rung, since #2442) it is their free slots only, shrunk inward to a 30-minute grid; the gaps between those slots still show when they are busy, to the half hour, so a meeting that starts and ends on the half hour shows exactly. See [asks-threat-model.md § T2](asks-threat-model.md#3-t2--stalking-via-availability) before widening this path or relying on this paragraph as a safety argument.

## The inbound pipeline

`POST /agent/v1/ask` and `GET /agent/v1/ask/:askId` are the routes another
Companion uses to ask. From v2026.11.26 four more carry linking and key notices
([The exchange](#the-exchange)), and with the optional `trust.tasks` feature on
there is also `POST /agent/v1/trust-tasks` ([`trust-tasks.md`](trust-tasks.md)).

```
verified (iss,sub) → peer link → known askId ?  replay, decide nothing
                                             :  ask record → grant evaluation
   → auto ?  execute run-as-owner + disclosure filter  :  owner's review inbox
```

### `askId` is a real idempotency key

It was documented as one and read by nothing, so a repeat minted a **second**
`ci.asks` row and was re-evaluated from scratch: an ask the owner had personally
approved landed back in review, and the approved answer never left their box.
`ci.peer_ask_correlations` now binds the asker's id to the ask it produced,
**scoped by peer link** — two peers may independently mint the same uuid, and
one must never collect the other's answer. A `request_digest` binds one key to
one question, so a key reused for a different ask is refused as malformed rather
than answered with the first question's answer.

### Collecting an answer a human approved

`GET /agent/v1/ask/:askId` is the return path. It is a **read**: it evaluates no
grant, runs no executor, creates no ask and writes no audit row — it can only
hand back a disclosure that already happened, and a replay is never wider than
the live answer was (no item references, and the cardinality rule the live path
applies).

**A poll, not a callback.** A callback inverts who has to be reachable: exactly
one direction of egress is required today (asker → responder), and
`checkEgressUrl` is built around that. A callback would make the *responder*
dial an address the *asker* supplied — a second and more directly
attacker-controlled SSRF sink, on the box that holds the data — and would make a
home appliance an inbound server for its peers.

**And not an oracle.** An unknown `askId` is not a 404; it is the ordinary
non-answer. A 404 would answer "has this peer ever asked me that?" for free, and
separate it from "asked, and refused". Its own rate-limit bucket (30/60s, versus
10/60s for asks) keeps collecting an answer from spending the budget that exists
to protect a human's review inbox.

Everything after the peer-link step is the machinery Phases 0–1 already built and tested. **Federation adds a transport and an identity, not a second policy engine.**

The route deliberately does **not** use `JwtOrApiKeyAuthGuard`: its portal path JIT-provisions a local user, which is exactly what must not happen for a peer. It calls `verifyClaims()` instead — verify, never provision.

## Security properties

| Property | How it holds |
|---|---|
| **No shadow accounts** | Inbound asks use `verifyClaims()`; a peer never mints a local user on a box it can merely reach. |
| **No cross-box account takeover** | Users bind on OIDC **`(issuer, subject)`**, never `email`. Email is re-assignable and not unique across issuers, so matching on it once a second issuer is trusted hands the account to whoever controls that address. Email survives only as a **one-time** link, gated on `email_verified`. |
| **Unlinked = refused** | An ask from an unknown or revoked peer is rejected without detail; a stranger can't distinguish "no such user here" from "you aren't linked". |
| **Revocation is immediate** | Only `status='active'` links match, so revoking takes effect on the very next ask. |
| **No existence oracle** | Declines and pending-review responses are shaped identically to "nothing found". |
| **Hostile input** | Bodies are zod-validated against the archetype union and rejected off-contract. The text then stored for the owner (the prompt, which is the subject, or availability's purpose when it has visible text, else the ask's own prompt; the data class; the stated purpose; the actor label) goes through the normalizer a local ask uses (`parseAskQueryInput`, `normalizeText`): NFKC, with zero-width, bidi and tag characters removed, and the ask marked `promptHiddenCharactersRemoved` when its prompt had any. A prompt left empty by that is refused as `Malformed ask`. Peer *responses* are equally untrusted — `PeerAskClient.normalize()` carries forward only recognized fields, folds anything that is not `answered` to `delivered`, and drops the peer's `reason` string outright rather than echoing an attacker-supplied string into the local UI. |
| **Directory lookups (not wired)** | Memory calls neither Portal route today. Portal search returns only entries that opted in (`discoverable`); resolving an exact handle returns any registered entry to a signed-in Portal account. |
| **Bounded blast radius** | Every outbound call is timeout-bounded; a slow or hostile peer degrades to a non-answer rather than hanging the caller. |
| **A non-answer says nothing about why** | The wire carries `answered` or `pending`, and one constant reason. A block grant, an ask in the owner's review inbox, an ask that expired, and an `askId` this box has never seen are the SAME reply. `declined` vs `pending_review` was a one-bit read on the grant matrix, mappable at 10 probes a minute — the same oracle #2210/#2216 closed for a local asker, which this had been cited as the precedent for. The collapse is made at the **responder**: hiding it on receipt would bind only a well-behaved asker while the word stayed on the wire. |
| **No SSRF** | Every server-side fetch goes through `peerEgressFetch()`, which is the only dialer in the domain. Three guards, not one: (1) `checkEgressUrl()` on the URL — https only, no credentials, no non-standard ports, no private/loopback/link-local/CGNAT/metadata/documentation address, no `.local`/`.internal`/bare-label name — including IPv4-mapped IPv6 in **both** spellings, since `URL` normalizes `::ffff:10.0.0.1` to hex, and every decimal/octal/hex/short IPv4 spelling, which `URL` folds to a dotted quad; (2) the resolved address is checked **at connect time** through the dispatcher's `lookup`, so there is no rebind window (see below); (3) **redirects are refused, not followed** — a peer answering `307 Location: http://127.0.0.1:11434/api/pull` used to have this box re-issue the POST, body intact, inside its own network. CGNAT specifically is opt-in-permittable ([below](#peering-over-a-private-network-tailscale--cgnat)); everything else in that list is unconditional. |
| **Token can't be replayed at another box** | The peer surface verifies a Portal token against **this box's own `peers.audience`**, not the broad first-party list. It refuses a Portal-token ask until that is configured. A signed `did:key` / `did:keri:D<x>` ask carries no token and needs `peers.memoryEndpoint` instead (see [Keyids that name themselves](#keyids-that-name-themselves-didkey-and-didkeridx)). |
| **A leaked token is enough only if signatures are turned off** | `peers.requireHttpSignature` ships **on** from v2026.11.26, so every peer ask needs a valid signature from a key on the sender's link. Turned off, a **Portal token alone authenticates a peer ask** from a peer whose link records no key: a request with no signature headers is not checked for a signature, so whoever holds a leaked token can ask as that peer for the token's lifetime, and a replayed request is not detected (only the `askId` idempotency key limits it). A signature that *is* offered is always verified, and a peer whose link **does** record a key is always held to it: an unsigned request naming that peer is refused whatever the switch says, because a box with a key signs every call. Turning `peers.requireHttpSignature` on refuses every peer ask without a valid **RFC 9421 HTTP message signature** over `@method`, `@target-uri` and an RFC 9530 `Content-Digest` of the body, with a nonce and a bounded window, from a key on the sender's link. The signature is the property that binds a request to *one* request and makes replay detectable; a bearer token structurally cannot. The box logs a warning at startup while `peers.audience` is set and the requirement is off. See [Message signatures](#message-signatures). |
| **Inbound flooding is bounded** | `PeerRateLimitService` limits on the verified `(issuer, subject)` of a Portal token. The limiter runs after the signature step in `PeerAskController`, which can read the peer's links first. A signed `did:key` / `did:keri:D<x>` ask carries no token: its identity comes from the signature header, so the link is read first (one indexed read) and a signer nobody linked is refused with a `401` **before** the limiter is consulted. The limiter therefore bounds only linked signers: anyone who can reach the route can send unlimited well-formed signed requests from fresh keys, at the cost of one parse and one read each. |
| **Timezone-independent availability** | All-day events expand on **UTC** day boundaries, so two boxes in different zones compute identical busy spans. |

## Data model

| Table | Holds |
|---|---|
| `ci.federated_identities` | `(issuer, subject) → user`, the binding key. `bind_method` records `sub` vs one-time `email_link`. |
| `ci.peer_links` | The local half of the trust graph: handle, endpoint, peer `(iss,sub)`, **the peer's Ed25519 public JWK + its RFC 7638 thumbprint**, trust tier, revocation, and `person_entity_id` — the person in *your* memory this peer is (what makes "do you know X?" resolvable). One live link per `(owner, key)`, so which link answers is never decided by heap order. |
| `ci.asks` | Gains `peer_link_id` + `direction`. `asker_user_id` is **nullable** with a CHECK that exactly one of `(asker_user_id, peer_link_id)` identifies the asker — an inbound ask has no local asker. |
| `ci.ask_grants` | Gains `grantee_peer_link_id` (exactly-one CHECK) so consent can address a peer, not just a household member. |
| `ci.ask_audit` | Records the peer **FK-lessly**, matching its durability contract: removing a peer must not erase the record of what was disclosed to them. |
| `ci.peer_identity_keys` | From v2026.11.26: each person's signing key, the private half encrypted. A retired key's row is kept. |
| `ci.peer_invites` | From v2026.11.26: invites, storing a hash of the secret, never the secret. Used, withdrawn and expired rows are kept. |

## Configuration

```jsonc
// backend/apps/api/config/default.json
"peers": {
  "directoryUrl": "",      // reserved: a CI-Portal directory client exists, but nothing calls it
  "memoryEndpoint": "",    // this box's own /agent/v1 base (https://<host>/api/agent/v1 behind the packaged gateway): peers store it on their link, and signed asks are checked against it. Memory publishes it to no directory: an invite code carries it (v2026.11.26), otherwise give it to your peers
  "handle": "",            // sent as askerHandle, which a receiver refuses empty. From v2026.11.26 an empty value sends the sender's own name; in v2026.11.19 it is REQUIRED to send. Memory does not register it in the CI-Portal directory or check it against the Portal's handle rules
  "audience": "",          // REQUIRED for Portal-token inbound asks: the audience Portal mints for THIS box
  "timeoutMs": 10000,      // bound on every outbound peer/directory call
  "requireHttpSignature": true  // true from v2026.11.26: every inbound peer ask needs a valid signature (see below)
}
```

Env: `CI_PEER_DIRECTORY_URL`, `CI_PEER_MEMORY_ENDPOINT`, `CI_PEER_HANDLE`, `CI_PEER_AUDIENCE`, `CI_PEER_TIMEOUT_MS`.
`peers.requireHttpSignature` has no environment variable; set it in a config file such as `config/local.json`.
The inbound surface is additionally gated by the **`ask`** feature flag (`ENABLE_ASK`), which
now ships **`true`**. Turning it off makes `POST /agent/v1/ask` return `503 Peer asks are not enabled`.
A Portal-token ask gets the same answer while `peers.audience` is unset. So does a signed ask while
`peers.memoryEndpoint` is unset or not an absolute URL (see
[Where peers can reach this box](#where-peers-can-reach-this-box)). A JSON POST to an `/agent/v1`
address the API has no route for gets `404`, so a caller can tell a switched-off ask route from a box
that has none. A switched-off `POST /agent/v1/trust-tasks` is the exception. It gives that same `404`
on purpose.

> **`peers.audience` is not optional for Portal-token asks.** Without it, a token issued for *any* first-party client would verify here — including one minted for a different Companion. The peer route refuses every Portal-token request until it is set, rather than falling back to the broad list. A signed `did:key` / `did:keri:D<x>` ask carries no token and does not consult it: it needs `ask` on, `peers.memoryEndpoint` set and a link the owner made (see [Keyids that name themselves](#keyids-that-name-themselves-didkey-and-didkeridx)).

> **Turning `peers.requireHttpSignature` off reopens unsigned Portal-token asks.** From v2026.11.26 it ships `true`, so after upgrading from an older release an ask with no valid signature is refused. Write it as a JSON boolean: it is read with `z.coerce.boolean()`, so the quoted string `"false"` reads as `true`. Off, with an audience bound, a valid Portal token for this box is all an inbound ask needs from a peer whose link records no key: a leaked token is a complete impersonation of that peer until it expires, and a replay is not detected. The box logs one warning at startup in that state. A link that records a key needs a signature either way. Turn it off only for a peer running a release from before per-person keys.

### Peering over a private network (Tailscale / CGNAT)

`checkEgressUrl` (`domains/peers/urlPolicy.ts`) refuses CGNAT space
(`100.64.0.0/10`) by default, alongside RFC1918, loopback, and link-local —
correct for the general case, since a hostile directory entry pointing there
would have this box reach into whatever network it happens to sit on. The
appliance is also routinely run **on** a Tailscale tailnet, which lives in
that exact range, so the default posture makes it impossible to federate two
Companions an operator has deliberately linked over their own private mesh.
Confirmed live: a real cross-machine `sendPeerAsk` between two genuinely
separate appliances over Tailscale refused with *"Peer endpoint not
permitted"* before this setting existed.

```jsonc
// backend/apps/api/config/default.json
"peers": {
  // ...
  "allowCgnatEndpoints": false   // CI_PEER_ALLOW_CGNAT_ENDPOINTS
}
```

**Off by default, and off is byte-identical to before this setting existed** —
every existing test, and every deployment that has not set the env var, sees
no change at all. Set `CI_PEER_ALLOW_CGNAT_ENDPOINTS=true` only when you have
personally linked this box's peers over a private network you trust (a
Tailscale tailnet, most commonly). Turning it on is a statement that **you**
are vouching for that address space, not the platform — it stays loud about
it: the box logs a warning at boot while the flag is set, and again the first
time it actually lets a peer call through that would otherwise have been
refused.

What it does **not** do, on purpose:

- **RFC1918 (`10/8`, `172.16/12`, `192.168/16`) stays blocked regardless.**
  That space is where an appliance's own infrastructure typically lives — its
  Docker network, its Postgres, a cloud VPC's internal services — so folding
  it into the same switch would trade a narrow, tested federation scenario for
  a much larger SSRF surface against the box's own internals. A deployment
  that genuinely needs RFC1918 peer egress needs its own explicit flag, not
  this one.
- **Loopback (`127.0.0.0/8`), link-local (`169.254.0.0/16`, including cloud
  metadata) and `0.0.0.0/8` are never gated by this flag, at any setting.**
  Those guard against the box dialing *its own* services — a different
  mistake than "I run a private mesh" — and no operator intent reopens them.
- **The DNS-rebinding and redirect protections are unaffected.** The
  connect-time address pin (`peerEgressLookup`) and the zero-redirects rule in
  `peerEgressFetch` apply to a CGNAT peer exactly as they do to a public one —
  a CGNAT-looking hostname that resolves (or rebinds) to a blocked address is
  still refused, flag or no flag; only which addresses are considered *in
  range to try in the first place* changes.

### Where peers can reach this box
<a id="where-peers-can-reach-this-box"></a>

A peer dials the `memoryEndpoint` on its link to this box over `https` on port 443 (`checkEgressUrl` allows no other port), so whatever terminates TLS on port 443 for that name must forward to this box. The examples in this guide write `https://<host>/agent/v1`, the shape of a box whose API is reached directly. The live runs below were made that way (Alice's API on port 3030), and the federation harness runs on loopback.

**A packaged install serves the API under `/api/`.** The production compose and Companion Hub publish only the gateway (port 8642), which serves the API under `/api/`. The endpoint to give peers is therefore `https://<host>/api/agent/v1`. A bare `/agent/v1` reaches the web app, not the API, and the web app answers a POST with `405`.

**Behind the gateway, set `peers.memoryEndpoint` to that same address.** The gateway removes `/api` from the path before the API sees it, so the API rebuilds the signed `@target-uri` from `peers.memoryEndpoint` (its authority and its path up to `/agent/v1`) and the rest of the path it received, never from `Host`. With `CI_PEER_MEMORY_ENDPOINT=https://<host>/api/agent/v1`, and peers linking exactly that address, a signed ask is checked against the URL the peer signed. That holds from v2026.11.19 on (Companion-Memory#3542; `signedTargetUri`, called from `PeerAskController.ts`). Releases before v2026.11.19, v2026.11.11 and earlier, rebuild the target from the endpoint's origin alone, so behind the gateway they refuse every signed ask with `401`: a `did:keri:D<x>` or `did:key` ask, and a Portal-token ask from a box that has a signing key. An unsigned Portal-token ask carries no signed URL, so the rebuild does not affect it. A Trust Task document does not depend on the URL at all: its proof covers the document, not the address it is posted to (`<memoryEndpoint>/trust-tasks`). The behind-the-gateway setup is covered by unit tests; this guide records no live run between two real boxes through a gateway.

**Three different conditions answer `503 Peer asks are not enabled`:** the `ask` flag is off, `peers.audience` is unset (for a Portal-token ask), or `peers.memoryEndpoint` is unset (for a signed ask). The messages are identical, so check all three. `401 Invalid token` covers a signature that fails, including one from a key no link names. A request that passes that step and then matches no link for the person it is for is answered `403` (`No peer link` or `Ambiguous peer link`).

**The production compose file gives the `api` service no `CI_PEER_*` value and no `env_file`.** A value in `.env` therefore does not reach it; add the variable to the `api` service's `environment:` block in an extra Compose file.

**With Companion Hub v0.3.15 or later, a Companion Memory installed from the Hub can take peer asks once the app has a public address.** No run of this between two real boxes is recorded here.

- From v0.3.15 (a development pre-release; v0.3.16 is the first stable release with it), Companion Hub's edge sign-in hands `/api/agent/v1/*` to the official Memory install unauthenticated, as it does `/powersync` and `/static`, and for no other app (`FORWARD_AUTH_APP_PUBLIC_PREFIXES` in `auth.controller.ts`); Memory checks every such request itself.
- The store listing (`apps/ci-memory` in CI-Marketplace, version 2026.11.26) sets `CI_PEER_MEMORY_ENDPOINT` to `${APP_PUBLIC_URL:-}/api/agent/v1`. The Hub writes `APP_PUBLIC_URL` when the app is exposed on a public address (Public Web chosen on the install form, or a custom domain). With none the value is not a URL, and the peer surface stays closed. An app installed earlier gets the line when it takes the new listing.
- A peer dials port 443 only, so a Private VPN address on the app's own port does not work. With the Hub's optional **Separate addresses for VPN apps** an app can have its own `https` address on port 443; peering over one was not tried, and the listing's endpoint comes from the public address, not from it.
- `peers.signingKeyJwk` and `peers.requireHttpSignature` still have no environment variable, and neither is needed for linking by invite. **Do not put `peers.signingKeyJwk` in the app's compose override**: that file is ordinary app configuration, not a secret store. The Hub's app-configuration API and its MCP tools return it, and Hub backups copy it.

## Federating two REAL boxes, end to end

Everything below was executed between two genuinely separate appliances — box A
("Alice", the responder) on a remote Tailscale node reached over real
Tailscale-issued TLS, box B ("Bob", the asker) on a laptop. The first run was on
2026-09-06 on `main` at `06b5dac91` and reached the inbound gate; **the run on
2026-09-07, on this branch, drove all four consent outcomes end to end.**

It is recorded here because the [federation harness](../backend/apps/api/scripts/federation-harness/README.md)
runs both boxes on one machine over loopback and therefore **cannot** exercise
`PeerAskClient`, `checkEgressUrl`, DNS resolution or TLS at all; its driver
calls `POST /agent/v1/ask` itself. These are the runs where the real outbound
client made the real call.

### What an operator must configure

On the **sender**:

| | |
|---|---|
| `CI_PEER_ALLOW_CGNAT_ENDPOINTS=true` | only if the peer is on a tailnet — see [above](#peering-over-a-private-network-tailscale--cgnat) |
| a peer link naming the peer's `/agent/v1` base (for a peer behind its own gateway, `https://<host>/api/agent/v1`) | an invite (v2026.11.26, [Linking by invite](#linking-by-invite)), `createPeerLink`, or the **People I'm linked to** tab |
| `CI_PEER_HANDLE` | Optional from v2026.11.26: when empty, the sender's own name is sent (else `companion`). REQUIRED in v2026.11.19. It is sent as `askerHandle`, and a receiver refuses an empty one with `400 Malformed ask`; the send still returns `delivered`, with reason `Peer error 400` |
| a credential for each send | From v2026.11.26: none from the app or the API, because every ask is signed with the sender's own key ([Linking by invite](#linking-by-invite)) and a peer linked by invite answers on that alone; the `ci asks send-peer` command still requires a token. In v2026.11.19: a `peerAccessToken` whose audience is the peer box's `peers.audience` (nothing issues one: gap 1 in [What a real operator still cannot do](#what-a-real-operator-still-cannot-do)), or, from the box's administrator account only, an empty token, with `peers.signingKeyJwk` set (config file, no env var) and its `kid` set to this box's own `did:key` or `did:keri:D<x>`. Without such a `kid` the keyid is the key's thumbprint, and the receiver refuses a no-token ask with `401`. The key and its `kid` change every signed ask this box sends, Portal-token asks included: read [Message signatures](#message-signatures) and [Keyids that name themselves](#keyids-that-name-themselves-didkey-and-didkeridx) first |

On the **receiver**:

| | |
|---|---|
| `CI_PEER_AUDIENCE` | REQUIRED for Portal-token asks. Without it every Portal-token ask is `503 Peer asks are not enabled`, the answer the `ask` flag gives when it is off (a JSON POST to an `/agent/v1` address the API has no route for gets `404`). A signed `did:key` / `did:keri:D<x>` ask does not consult it |
| `peers.requireHttpSignature` (config file, no env var) | ships `true` from v2026.11.26, which refuses any ask without a valid signature; turned off, it still refuses an unsigned ask from a peer whose link records a key. The runs below had it `false` |
| `CI_PEER_MEMORY_ENDPOINT` | the `/agent/v1` base peers store on their link to this box: `https://<host>/api/agent/v1` behind the packaged gateway (as in `docker-compose.production.yml`), which strips `/api`; a bare `https://<host>/agent/v1` there is served by the web app, which answers a POST with `405` (see [Where peers can reach this box](#where-peers-can-reach-this-box)). Signed requests are checked against `<this value>/ask`, so peers must link exactly this address. REQUIRED for a signed `did:key` / `did:keri:D<x>` ask: without it every signed ask is `503` |
| `PORTAL_OIDC_ENABLED` / `PORTAL_OIDC_ISSUER` / `PORTAL_OIDC_JWKS_URI` | the trust anchor the peer's token is verified against |
| the `ask` feature flag | ships `true` |
| **`peer_links.peer_issuer` + `peer_subject`** | `createPeerLink` / `updatePeerLink`, or `ci peers add --peer-issuer … --peer-subject …` — see [below](#binding-a-link-to-the-peers-identity) |

On the Portal-token path both boxes must agree on the issuer. The receiver must be reachable at
`https` on port 443 or `''` (`checkEgressUrl` allows no other port).

A Companion Memory installed from Companion Hub receives peer asks only with Companion
Hub v0.3.15 or later and a public address. See
[Where peers can reach this box](#where-peers-can-reach-this-box).

### Confirmed working over the real network

Sender-side egress into CGNAT, and the whole inbound gate chain, are now proven
against a real box rather than a loopback stand-in. The two runs below differ
**only** in the flag, on identical code:

```
CI_PEER_ALLOW_CGNAT_ENDPOINTS=false → sendPeerAsk … reason: "Peer endpoint not permitted"
CI_PEER_ALLOW_CGNAT_ENDPOINTS=true  → sendPeerAsk … reason: "Peer error 403"
```

A `403` means the request **left the box**: real `PeerAskClient`, real
`checkEgressUrl`, real DNS to a `100.64.0.0/10` address, real TLS, and on the
receiver a real `jwtVerify` against a real remote JWKS with issuer, audience and
expiry all checked. The `403` is `PeerAskService.resolveLink` refusing an
identity it has no link for — the one step below.

### The exact values the two live boxes ran with

Reproduced verbatim from the 2026-09-07 run, so the table above has something
concrete under it. Nothing here is a default worth copying; the *shape* is.

**Bob — the asker.** No inbound surface, so no `PORTAL_OIDC_*` and no
`CI_PEER_AUDIENCE` of its own is load-bearing:

```bash
DATABASE_HOST=localhost   DATABASE_PORT=45432
PORT=47030                CI_ROLE=web
ENABLE_ASK=true
CI_PEER_HANDLE=bob
CI_PEER_MEMORY_ENDPOINT=http://127.0.0.1:47030/agent/v1
CI_PEER_TIMEOUT_MS=30000            # a tailnet round trip is not a loopback one
CI_PEER_DIRECTORY_URL=              # no directory; the link is written by hand
CI_PEER_ALLOW_CGNAT_ENDPOINTS=true  # Alice is on 100.64.0.0/10
```

`CI_PEER_ALLOW_CGNAT_ENDPOINTS` announces itself at boot, and an operator who
does not see this line has not set it:

```
[configuration] CI_PEER_ALLOW_CGNAT_ENDPOINTS is set — peer egress may now dial
addresses in 100.64.0.0/10 (CGNAT space, including Tailscale). …
```

**Alice — the responder.** The three `PORTAL_OIDC_*` values are the trust anchor
and `CI_PEER_AUDIENCE` is the one that turns a `503` into a real evaluation:

```bash
DATABASE_HOST=localhost   DATABASE_PORT=35267   # NOT 5432 — see the note below
PORT=3030                 CI_ROLE=web
PORTAL_OIDC_ENABLED=true
PORTAL_OIDC_ISSUER=http://127.0.0.1:14000
PORTAL_OIDC_JWKS_URI=http://127.0.0.1:14000/.well-known/jwks.json
PORTAL_OIDC_AUDIENCE=ci-server
CI_PEER_HANDLE=alice
CI_PEER_AUDIENCE=ci-server-box-a    # the ONLY `aud` an inbound token may carry
CI_PEER_MEMORY_ENDPOINT=https://alice.example.ts.net/agent/v1
```

The issuer on `127.0.0.1:14000` is the repo's own harness issuer, started on the
responder before the API:

```bash
yarn workspace @ci/be-api run exec -- \
  scripts/federation-harness/index.ts serve-idp 14000
```

It must be up **before** the API boots: `jose` re-fetches the JWKS on a cache
miss, so a box that starts against a dead issuer verifies nothing and says so
only at the first ask. It binds loopback only, on purpose — a JWKS is public, but
the fixture key that signs against it is not.

> **Resolve the database port explicitly.** A sibling worktree's compose project
> can hold host `5432` with a schema that has no `ci.peer_links` at all, and an
> unset `DATABASE_PORT` then attaches to the wrong box while looking healthy —
> which cost two earlier runs. Read it off the project you mean:
> `docker ps --filter label=com.docker.compose.project=<project>`.

### The four consent outcomes, driven live

Every row below was driven from Bob's real `sendPeerAsk` mutation over the real
network, and verified in the databases on **both** boxes rather than from the
response payload alone.

| | Bob asked | Alice's `ci.ask_audit` | what crossed |
|---|---|---|---|
| **auto** | `content` / `events` | `auto_answered`, `consent_basis` = the standing grant's id, `disclosed_count` 50 | `"50 matching items."` on the *synchronous* reply; Alice's `askInbox` never held the ask |
| **review** | the identical `content` / `events` ask, standing grant revoked | `answered`, `consent_basis` **null** (a human decided, not a grant), `disclosed_count` 50 | nothing synchronously (`delivered`); the answer after `approveAsk` + `runAsk`, collected on the poll route |
| **decline** | `content` / `messages` | `declined`, `disclosed_count` 0 | nothing — see below |
| **ceiling** | `availability` / `calendar` under a grant with `maxDisclosure: count` | `auto_answered`, `backing_entities` = **3 event ids**, `disclosed_count` 3 | `"…have 3 free slots in that window."`, `items: []` |

**auto and review are the same ask.** The second row was produced by revoking
the standing grant and re-sending byte-identical input; it stopped auto-answering
and appeared in Alice's `askInbox` instead. That is the grant deciding the
outcome, not the question.

**A decline is not distinguishable from a pending ask.** Three polls, one after
a real `declineAsk`, one on an ask Alice had simply not looked at, and one naming
a correlation id that never existed:

```
GET /agent/v1/ask/01a07a64-…   (declined)      → {"status":"pending","reason":"No answer is available"}  200
GET /agent/v1/ask/smoke-…      (under review)  → {"status":"pending","reason":"No answer is available"}  200
GET /agent/v1/ask/never-sent-… (never existed) → {"status":"pending","reason":"No answer is available"}  200
```

Byte-identical, including the status code. `askerVisibleStatus` collapses
everything except `answered` to `delivered`/`pending`, so "no" and "not yet" and
"who?" are one outcome on the wire. This is a privacy property, not a rough
edge: an asker who could tell them apart could probe for what a peer holds by
watching which questions get refused.

**The ceiling caps what crosses, and the audit records what was read.** Under
`maxDisclosure: count`, Alice's audit row carried the three concrete event ids
that backed the answer:

```json
["01a010f5-782f-74ba-ae29-aa618f37f779",
 "01a010f6-ea53-747f-9a77-98511f4002c8",
 "01a010f6-ead1-746e-82c5-cecdeca2f373"]
```

while Bob's stored answer carried `disclosed_entities: []` and a bare count. The
control run matters more than the numbers: revoking the capped grant, adding an
uncapped one, and re-sending the *same* ask changed the answer to

```
"…have 3 free slots in that window (longest 20460 min)."
```

Same three backing entities read either way — the grant's ceiling sits below the
`trusted` tier's, and the two are combined by taking the lesser, so removing it
let the tier's rung through and one more fact about Alice's calendar crossed.

### Binding a link to the peer's identity
<a id="binding-a-link-to-the-peers-identity"></a>

`PeerAskService.resolveLink` routes an inbound ask with
`PeerLinkService.findActiveByPeerIdentity(issuer, subject)`, reading
`peer_links.peer_issuer` / `peer_subject`. **This no longer needs SQL.**

```graphql
mutation { createPeerLink(input: {
  peerHandle: "alice@portal.example"
  memoryEndpoint: "https://alice.example/agent/v1"
  peerIssuer: "https://portal.example"      # iss of the token Alice will present
  peerSubject: "alice-box-a"                # its sub claim
  trustTier: peer
}) { success peerLink { id peerHandle trustTier } } }
```

```bash
ci peers add alice@portal.example https://alice.example/agent/v1 \
  --peer-issuer https://portal.example --peer-subject alice-box-a
# or, on a link that already exists:
ci peers update <id> --peer-issuer https://portal.example --peer-subject alice-box-a
```

Four things about this surface are deliberate:

- **Write-only.** `PeerLinkType` still does not project the pair, and
  `PeerLinkResolver.test.ts` pins that it never reaches JSON — from the read
  query *or* from the mutations that set it. An operator binding a link already
  holds the identity; reading it back would only let anything with a session
  enumerate every identity this box answers to.
- **Absent means unchanged.** Omitting either field on `updatePeerLink` leaves
  the stored value alone, exactly like `displayName` and `trustTier` — a rename
  must never silently unbind a federated peer. Correct a wrong binding by
  re-binding it, or revoke the link.
- **Both or neither, never blank.** `findActiveByPeerIdentity` filters on both
  columns, so half a pair can never match: it is inert while looking bound.
  `PeerLinkService.upsert` refuses it as a `400` in front of the write, and the
  CLI refuses it before the round trip.
- **One live link per (owner, identity).** `peer_links_owner_identity_live_uniq`
  — a second live link of the same owner naming the same `(iss, sub)` is a
  `409`. Scoped to the owner and partial on `revoked_at IS NULL`; see the
  migration for why global uniqueness would be *worse* rather than stricter, and
  `PeerLinkIdentityBinding.integration.spec.ts` for the proof.

Two members of the same box may still each link the same peer. That collision is
reachable on purpose: `findActiveByPeerIdentity` is box-wide. From v2026.11.26 an
ask sent over a `did:key` link names its **recipient**, the `did:key` of the person
it is for, and `resolveLink` keeps only that person's link: two
matches become one, and an ask naming someone not linked to the sender is refused
as `No peer link`, never answered through another member's link. A collect needs
no recipient, because the correlation was recorded against exactly one link. With
no recipient (a v2026.11.19 sender, or a link that is not a `did:key` link), two matches
are still refused as an *"Ambiguous peer link"* rather than answered as an
arbitrary member.

**Verified against a live box on 2026-09-07.** The binding above was written to
the responder with `updatePeerLink`, over HTTPS, using nothing but the API:

```json
{"data":{"updatePeerLink":{"success":true,
  "peerLink":{"peerHandle":"bob","trustTier":"trusted","status":"active"}}}}
```

and read back out of the responder's own database:

```
 peer_handle |      peer_issuer       | peer_subject | trust_tier | status
-------------+------------------------+--------------+------------+--------
 bob         | http://127.0.0.1:14000 | bob-box-b    | trusted    | active
```

The inbound ask that had been answering `403 No peer link` before this write
resolved a link on the next attempt. Note the payload: the mutation confirms the
write without echoing the pair, which is the write-only property above.

What a directory lookup would add is filling these in for you — `peers.directoryUrl`
exists precisely so a handle can resolve to an endpoint *and* an identity, and
`PeerDirectoryService` still does not populate a link. That is convenience now,
not a blocker. Nothing calls it, and the directory is not ready to be called
(gap 3 below).

### What a real operator still cannot do

> **Δ 2026-11-19, from v2026.11.26 — gaps 1 and 2 are closed for links made by invite.** No token
> is needed: every ask is signed with the sender's own key, and the other side
> answers through the `did:key` link the invite made. Answers that arrive later
> are collected by `PeerAnswerCollectionCron` and `collectPeerAnswer`. See
> [Linking by invite](#linking-by-invite). Gap 1 still holds for the Portal-token
> path, and gap 3 is unchanged and no longer in the way.

Three gaps remained, and none is a policy hole: all three are missing plumbing.
The first two survived the 2026-09-07 run and were worked around by hand; the
third is why the directory is not used at all.

**1. There is no way to obtain a peer access token.**
In v2026.11.19, and when that run was made,
`SendPeerAskInput.peerAccessToken` is non-nullable and documented as *"Supplied
by the caller until Portal token exchange lands; this box never mints or stores
it"* (`domains/graphql/types/AskInputs.ts`). From v2026.11.26 the field is
optional, and the box still mints none. CI-Portal has a peer **directory**
(`apps/hono-app/src/domains/peers/` — register / resolve / search) but **no
token-exchange endpoint and no peer audience minting**, so there is nothing for
an operator to call. Every ask above carried a token minted from the repo's own
fixture key.

For a test run the repo's loopback issuer
(`scripts/federation-harness/idp.ts`) is the documented stand-in; it is a real
RS256 issuer publishing a real JWKS, and pointing `PORTAL_OIDC_ISSUER` at it
changes *who* the box trusts without weakening any check — signature, issuer,
audience and expiry are all still verified on their merits. It must never be a
real box's issuer: **the signing key is checked in.**

**2. The asker's box cannot collect an answer it did not get synchronously.**
This is the sharper of the first two, because it makes the `review` outcome a
dead end for the asker's *records*.

`OutboundAskService.pollForAnswer` is the asker's half of the return path — it
polls the peer, absorbs the answer and moves the local ask to `answered`. It is
written, documented and unit-tested. **In v2026.11.19, and when that run was made,
nothing calls it**: no GraphQL mutation (`AskResolver` wires only
`outboundAskService.send`), no REST route, no `ci asks` subcommand, and a search of the
v2026.11.19 source finds only its own definition, a comment and its test. From
v2026.11.26 `AskResolver.collectPeerAnswer` and `PeerAnswerCollectionCron` call it
(see the Δ above).

The consequence is visible in the run above. The reviewed ask was approved on
Alice and the answer *was* served over the real network —

```
GET /agent/v1/ask/<correlationId>   → 200
{"status":"answered","answer":{"form":"existence","summary":"50 matching items.",
 "items":[],"disclosedCount":50,"withheldCount":0}}
```

— but that request was issued by hand with `curl`. On Bob the row stayed
`delivered` with zero `ci.ask_answers` rows, because no product surface existed
then to make Bob's own server perform that poll. Re-sending does not help:
`OutboundAskService.toBody` mints a **fresh correlation id per send**, so a
second `sendPeerAsk` is a new ask on the peer, not a collection of the old one.

In v2026.11.19, where nothing calls `pollForAnswer`, `auto` is the only outcome an
asker's appliance records end to end on its own.

**3. Nothing publishes a directory entry, and the directory cannot be used as it stands.**
No code in Companion Memory, the CI-Portal web app or Companion Hub calls the
Portal's `POST /api/peers`. The Portal's peer routes accept only a browser
session cookie, so a box's own token is refused. The endpoint an entry carries
is whatever the registrant typed: the Portal checks the URL's shape, not that
the registrant controls the host. Wiring `PeerDirectoryService` needs Portal
changes first.

## Known limitations

> **Δ 2026-08-23 — two entries below were stale and are corrected in place.** Peer links and
> peer grants both have write paths now, and the ask surface has a route. **Re-verified
> later the same day against `origin/main` at `b82014a1b`** (the earlier note cited
> `8cd68dbe6`, since superseded by the nav restructure): every correction below still
> holds, and Asks additionally gained a **Power Rail entry of its own** — gated on `ask`,
> deliberately the same flag as the route and the resolvers, so the rail row and the page
> it points at can never disagree (`layouts/Main/railDestinations.ts`). The full, current
> gap list — including three ways peer-link revocation is still incomplete — is
> [`asks-system-guide.md` §9](asks-system-guide.md).

- ~~**There is no way to create a peer link except by hand.**~~ **Fixed.** `PeerLinkResolver`
  ships `myPeerLinks` / `peerLink` / `createPeerLink` / `updatePeerLink` / `revokePeerLink`,
  and the `/asks` page's **People I'm linked to** tab drives all of them —
  at that point linking a peer and setting a trust tier was the one journey that completed
  end to end through the UI. `createAskGrant` likewise accepts `granteePeerLinkId` now (resolved
  through an owner-scoped read before it is stored), so a **peer grant** is no longer
  SQL-only either. **Also fixed:** both mutations now set `peer_issuer` / `peer_subject`,
  which is what an inbound ask is actually matched on — see
  [Binding a link to the peer's identity](#binding-a-link-to-the-peers-identity). The web
  form does not collect the pair: from v2026.11.26 an invite sets a `did:key` pair on both
  sides, and binding a Portal identity is still API/CLI-only.
  The gaps that remain in this area, including how complete peer-link revocation is, are
  listed in [`asks-system-guide.md` §9](asks-system-guide.md) (an earlier version of this note
  said that editing a link erases its revocation timestamp and that `PeerLinkResolver` is not
  gated by the `ask` flag; neither is true now: `upsert` keeps `revokedAt`, and every
  `PeerLinkResolver` operation checks the flag).
- ~~**The ask surface is not reachable in the shipped web app.**~~ **Fixed.** `App.tsx`
  registers `/asks` behind `isFeatureEnabled('ask')` — flag-gated routes here are never
  registered rather than blocked, because with the flag off every ask mutation returns
  `success: false` and the route would be a page of dead buttons. The page has six tabs
  (For you · Ask someone · Sent · Who can ask me what · People I'm linked to · What I've
  shared) and is screenshotted in [`asks-system-guide.md` §8](asks-system-guide.md). Two
  things this note listed as not working have changed. The page now calls `createAskGrant`
  (`CREATE_ASK_GRANT` in `AsksPage.tsx`, from v2026.11.19 on), so an owner can create
  a standing grant through the product. The composer cannot send **across boxes** in
  v2026.11.19, where it says so itself because `sendPeerAsk` needs a Portal-minted access
  token this box cannot issue. From v2026.11.26 the composer sends to any link that names the
  peer by its own key, signed with your key and with no token.
- ~~**DNS rebinding** is not closed…~~ **Closed.** This used to say that pinning the resolved IP
  through the socket "is not something Node's `fetch` exposes". That was wrong, and the
  counter-example was already in-tree: `domains/embed`'s `UnfurlFetcher` pins addresses through
  an undici `Agent` whose `connect.lookup` refuses blocked answers. `peers/urlPolicy.ts` now uses
  the same mechanism — a name that resolves to a private address is refused at connect time, and
  a name that resolves to *both* a public and a private address is refused outright rather than
  raced. One thing the connect-time guard does **not** cover: `net.connect` skips `lookup`
  entirely for a literal IP, so `checkEgressUrl`'s literal-address checks are load-bearing, not
  redundant (pinned by a test that measures it).
- ~~**Rate limits are per-process and in-memory.**~~ **Fixed** (#2475): the rate limits and the signature nonce cache keep their state in `ConsumptionStore`, which is Postgres unless `consumption.store` is `memory`, so they are shared across replicas and survive a restart.
- **The peer access token is supplied by the caller**, not minted here, until Portal token exchange lands. (In v2026.11.19 it is required for a Portal-token ask; from v2026.11.26 the app sends none and signs with the sender's own key, see [The token](#the-token).)
- ~~**Nothing in GraphQL drives the collect route.**~~ **Fixed in v2026.11.26.** In v2026.11.19
  `OutboundAskService.pollForAnswer` and `PeerAskClient.poll` exist and are tested, but no mutation
  calls them. From v2026.11.26 the `collectPeerAnswer` mutation (`AskResolver`) and
  `PeerAnswerCollectionCron` call `pollForAnswer`; the mutation is named
  `collectPeerAnswer`, not `pollPeerAsk`. The federation harness still drives
  `GET /agent/v1/ask/:askId` itself.
- **`SendPeerAskPayload.answer` is never populated.** The peer's answer IS persisted locally
  the moment it arrives, so it reads through `askAnswer(askId)` like any other — which is
  the only route that works for an answer collected later anyway — but the field on the
  send payload stays null.

## Sending an ask (outbound)

`OutboundAskService` + the `sendPeerAsk` GraphQL mutation are the outbound half. The two directions are deliberately separate services: **inbound** treats the ask as hostile and the local owner as authoritative; **outbound** treats the local user as authoritative and the **peer's response** as untrusted. Conflating them would blur which side of the trust boundary each piece of data came from.

Two details worth knowing:

- The local `Ask` row is written **before** the request leaves, so an outbound ask is auditable even when the peer never answers — a peer that goes silent still leaves a record that this box asked.
- A **fresh correlation id** is sent per ask, never the local row id, which would leak this box's identifiers to the peer. It is persisted before the request leaves too: the id is minted internally and returned to nobody, so without the row a send that comes back with no answer — the only case a poll exists for — could never be named again.
- The peer's answer is **persisted** when it arrives: a `ci.ask_answers` row with `answer_source: 'peer'`, the local ask driven to `answered`, and one audit row, all in one transaction. Nothing used to write any of it, so even an auto-answered federated ask left this box with no readable answer. The responder's `consent_basis` is deliberately NOT stored — it is their grant id, and "standing pre-authorization or human decision?" is exactly the distinction the collapsed wire status exists to stop crossing.
- An outbound ask that was **not** answered writes no audit row at all. It is not a terminal outcome — it can still be collected — and the previous behaviour (an `outcome: 'declined'` row beside an ask still sitting at `delivered`) both contradicted itself and would now double-count once the answer was collected.

An unknown handle and a revoked link are refused **identically**, so a caller cannot use the error to discover which handles the owner has ever been linked to.

### Purpose, and what it is for

`peerAskBodySchema` carries a body-level `purpose`, and `toAskQuery` writes it into `filters.purpose` on **every** archetype.

It did not, and that was a real (if fail-closed) defect: `scopeCoversQuery` reads `filters.purpose`, and nothing ever wrote one — `availability` folded its purpose into the *prompt* and the other two archetypes had no field at all. A purpose-limited grant therefore matched **no inbound peer ask, ever**. It failed closed, so nothing leaked; the feature was simply dead across boxes, silently, with no signal to the owner who set it.

Two different treatments, deliberately:

- **Stated intent is carried, shown, and never judged.** UMA-for-agents' recommendation #15 — carry a requester's purpose unread and let policy notice its *absence* rather than judge its truthfulness. This box cannot verify why anyone wants anything, so the review card attributes it (*"They say this is for: …"*) and says so plainly when none was stated.
- **A purpose-LIMITED grant is enforced**, because that is the owner writing down their own narrowing ("only for the wedding invites"). It can only ever refuse to match, never widen — and a grant that names a purpose is not satisfied by an ask that states none.

`canonicalPurpose` is its own function rather than a reuse of `canonicalDataClass`. Same normalizer today, different contract: a data class is a token from a closed vocabulary and may one day be aliased or singularized; a purpose is a short human phrase and must not be.

### Message signatures
<a id="message-signatures"></a>

The bearer token answers "who is asking". It cannot answer "is this the request they asked", and that gap is a property of bearer tokens rather than of the implementation:

- **A leaked token is a complete impersonation** for its whole lifetime — nothing binds it to the request it arrived on.
- **Nothing binds it to the body.** Anything on the path can rewrite the question and the token still verifies.
- **Replay is undetectable.** Only the `askId` idempotency key limits the damage, and it limits it per-key, not per-request.

**None of the three applies by default from v2026.11.26.** `peers.requireHttpSignature` ships `true` there, so every peer request must carry a valid signature. With it turned off, a request with no signature headers is served on the token alone unless the sender's link records a key, and all three apply to it.

UMA-for-agents makes retiring bearer RPTs its recommendation #4 for exactly this. Both peer routes accept RFC 9421 signatures. Since key sets (ADR 005), a request carries **two**, one from each key of the sender's key set, over the same components, window, keyid and nonce, and both must verify (`httpSignature.ts`, `PeerSignatureService.ts`):

```
Content-Digest: sha-256=:<base64>:
Signature-Input: sig-ed=("@method" "@target-uri" "content-digest");created=…;expires=…;keyid="ck1:<hash>";alg="ed25519";nonce="…", sig-pq=("@method" "@target-uri" "content-digest");created=…;expires=…;keyid="ck1:<hash>";alg="ml-dsa-65";nonce="…"
Signature: sig-ed=:<base64>:, sig-pq=:<base64>:
```

A request with one of the two, a third member, two members whose parameters differ other than `alg`, or the single `ci=` signature this profile used before key sets, is refused. The `keyid` must be a `ck1:` id, and the receiver verifies against the key set the matching link records. RFC 9421 has no registered ML-DSA algorithm; its `alg` parameter is free-form. The ML-DSA-65 signature is 3,309 bytes, so the `Signature` header is about 4.5 kB.

> **What the rest of this section says about single Ed25519 signatures, recorded keys (`peer_key_jwk`) and `did:key` / `did:keri:D<x>` keyids describes releases before key sets.** Those links now answer nothing (see [Linking by invite](#linking-by-invite)), and a request signed that way is refused.

The profile is deliberately narrow — `ed25519` only, exactly five parameters, exactly one label — and `httpSignature.ts` **rejects** anything outside it rather than skipping past it. A permissive parser here accepts signatures that cover less than they appear to.

Details that are load-bearing rather than incidental:

- **The digest covers the raw bytes.** `BodyParserMiddleware` retains the unparsed body for `/agent/v1` only (a `verify` hook on express `json()`), because `JSON.stringify` of a parsed object is not guaranteed to reproduce what the sender sent. Re-serializing before digesting is the classic way to make a check pass over content nobody signed. Scoped to that one prefix so a second copy of every 10mb GraphQL body is not retained.
- **`@target-uri` is built from config, never from `Host`.** It is a *signed* component, so whatever this box reconstructs is what gets checked; letting a caller pick the authority half would let a signature minted for `evil.example` verify here. The authority and any path prefix come from `peers.memoryEndpoint`, and the rest of the path comes from the route, so `https://<host>/api/agent/v1` verifies behind the gateway ([Where peers can reach this box](#where-peers-can-reach-this-box)) — the same rule as UMA's "authorization inputs never come from transport headers". A box with no published endpoint refuses to verify at all rather than guessing.
- **The window is bounded at both ends.** `expires` is the *sender's* choice, so `MAX_SIGNATURE_LIFETIME_MS` (5 min) caps it — otherwise a peer signs one request with a year-long window and has a bearer token again. That bound is also what keeps the nonce cache finite.
- **The nonce cache is the replay defence**, checked *last* and only for an otherwise-valid signature: checking earlier would let an attacker burn a victim's nonce with a corrupted copy and deny the honest request behind it. Scoped per key thumbprint so one peer cannot burn another's. Nonces are claimed in `ConsumptionStore` (Postgres by default; `consumption.store`), so a nonce is single-use across replicas and restarts, and a claim that cannot reach the database is refused. With `consumption.store` set to `memory` the cache is per-process again.
- **The key and the token must agree.** A signature is accepted only when a live link holds that key *and* names the same `(issuer, subject)` the token asserts. Accepting any link that merely holds the key would let peer A's signature authorize a request carrying peer B's token. The key may be named by its thumbprint or, since Companion-Memory#3542 (v2026.11.19 and later), by the `did:key` or `did:keri:D<x>` that spells it.
- **One refusal for every failure.** Missing, malformed, unknown key, bad digest, replayed, wrong peer — all raise the identical 401. Which check failed is a fact about this box's configuration and the owner's links; the reason is logged where the operator sees it and the caller does not.

**Δ 2026-11-19, from v2026.11.26: asks are signed with the sender's own key, not this one, and the second switch ships on.** What follows describes the box key. From v2026.11.26 it signs only Trust Task responses and asks sent through `signOutbound` without a signer (tests), so setting it does not change how this box signs its asks; in v2026.11.19 it signs asks when `peers.signingKeyJwk` is set. There are two switches, deliberately (the first matters for asks only in v2026.11.19). Setting `peers.signingKeyJwk` makes this box *sign*; setting `peers.requireHttpSignature` makes it *demand* signatures. An offered signature is always verified even when not required, which is what lets an operator confirm both sides interoperate before flipping the second switch. With the second switch off, a Portal-token ask with no signature is accepted from a peer whose link records no key, and none of the properties above holds for it (recording a peer's key on its link is a per-peer version of the switch: from then on that peer's unsigned asks are refused); the box logs a warning at startup while `peers.audience` is set and the switch is off. The second switch ships on from v2026.11.26. Turning it on refuses (with the same `401`) every ask that has no valid signature from a key on the sender's link, including asks from peers that do not sign yet. Generate a key with:

```bash
node -e "const {generateKeyPairSync}=require('node:crypto');console.log(JSON.stringify(generateKeyPairSync('ed25519').privateKey.export({format:'jwk'})))"
```

The peer records the **public** half on its `ci.peer_links` row (`peer_key_jwk` + `peer_key_thumbprint`); `publicKeyFromJwk` refuses a JWK carrying `d`, so a private key cannot be stored there and then used to "verify" its own signatures.

**There is no API or CLI for recording a peer's key yet** (no code in the API or CLI writes `peer_key_jwk` or `peer_key_thumbprint`). Where signatures are required (the default from v2026.11.26), a peer that signs in with a Portal token can therefore ask only once its key is recorded by hand; link such people by `did:key` or `did:keri:D<x>` instead, through an invite or `createPeerLink`. The key to record is the one the sender signs with. A v2026.11.19 sender signs with its box key, which the commands below print. A sender on v2026.11.26 or later signs with the sending person's own key, which these commands do not print, so link that person by their `did:key`. On the receiving box, record a box key with SQL, on the link that names the sender's Portal identity:

```sql
UPDATE ci.peer_links
   SET peer_key_jwk = '<public JWK>'::jsonb, peer_key_thumbprint = '<thumbprint>'
 WHERE id = '<link id>';
```

The JWK must be the public half only (`{"crv":"Ed25519","kty":"OKP","x":"…"}`; a `d` member makes `publicKeyFromJwk` refuse it). The sender prints it from its private JWK file:

```bash
node -e "const c=require('node:crypto');const k=c.createPrivateKey({key:JSON.parse(require('fs').readFileSync(process.argv[1],'utf8')),format:'jwk'});console.log(JSON.stringify(c.createPublicKey(k).export({format:'jwk'})))" key.jwk
```

The thumbprint is the RFC 7638 base64url SHA-256 of `{"crv":"Ed25519","kty":"OKP","x":"…"}`, 43 characters:

```bash
node -e "const j=JSON.parse(process.argv[1]);console.log(require('node:crypto').createHash('sha256').update(JSON.stringify({crv:j.crv,kty:j.kty,x:j.x})).digest('base64url'))" '<public JWK>'
```

A signed request's one-time value (its nonce) is spent when the signature checks out, before the rate limit and the body checks, so a request refused after that point has to be signed again. Both columns are set together, and an owner can hold only one live link per key. Until the receiver has done this, every signed ask the sender makes to it is refused: `401`, or `503` if the receiver has no `peers.memoryEndpoint`. So do not set `peers.signingKeyJwk` on a v2026.11.19 box that asks Portal-linked peers until each of them has recorded the key. On such a box leave `kid` unset too while any of them runs a release from before Companion-Memory#3542 (v2026.11.11 and earlier; v2026.11.19 and later have it): such a peer refuses a `did:key` or `did:keri:D<x>` keyid even with the key recorded (see [Keyids that name themselves](#keyids-that-name-themselves-didkey-and-didkeridx)). On a Companion Memory installed from Companion Hub, do not set the key at all yet ([Where peers can reach this box](#where-peers-can-reach-this-box)).

### Keyids that name themselves: `did:key` and `did:keri:D<x>`

> **Before key sets only.** Since migration `20261221222845_peer_key_sets.sql` a signed peer request under either keyid is refused, no new link may be made under either issuer, and existing ones answer nothing. This section is kept for operators of earlier releases. The forms are still parsed for Trust Tasks (`did:keri`) and Local.Pub lookups, which ADR 005 keeps off until they have a post-quantum form.

A `keyid` may be an identifier that **is** the key, so a signature verifies with no Portal token, no log and no network. Two forms are accepted (`peers/selfCertifyingKeyId.ts`); each belongs to a link under its own issuer whose subject is the keyid itself.

| `keyid` | `peerIssuer` | What it is |
|---|---|---|
| `did:keri:D<jwk-x>` | `did:keri` | This box's own convention (`sovereignKeyId.ts`), where `<jwk-x>` is the key as a JWK `x`. **Not CESR.** A real KERI `D…` prefix is usually refused, but about one in four (those whose key ends in two zero bits) also parse as the `D<jwk-x>` form of a different key that nobody holds, so a request signed under one fails to verify; it never authenticates anyone. It also refuses the 48 weak encodings below. That refusal is **new in this change** (the form used to check only the length and the canonical base64url), it is always on, and no flag controls it. |
| `did:key:z6Mk…` | `did:key` | The W3C CCG `did:key` method for one Ed25519 key: `z` + base58btc(`0xed 0x01` ‖ 32-byte key). A published encoding, checked against independent vectors in `didKeyId.spec.ts`. Read strictly: the key must be canonical, not a weak key, and a point on the Ed25519 curve (below). |

Refused for both: a DID URL (`#fragment`, query, path); any other key type; any DID whose key **can rotate** (`did:web`, `did:webvh`, `did:scid:vh`, KERI `E…` AIDs), because reading one means resolving a log, and a verifier that skipped that would accept a key its owner had retired (adopting a log-resolving library is an open item of ADR-0016, `adr/0016-local-pub-alongside-keri.md` in the CI-Engineering repository; these patterns must not grow into it); and a **weak key**. That is 48 encodings, refused for two different reasons. The points of small order (10 encodings with a canonical `y`, counting the negative-zero spellings of two of them) let a signature be made without any private key. The 38 non-canonical spellings (`y` from the field prime up, at either sign) are second names for a key that already has one, or names for no point at all (at least 14 of the 38 spell no point), so one key would have two identifiers; four of the 38 (`y` equal to the prime or to the prime plus one, at either sign) also decode to small-order points and are forgeable, which makes 14 of the 48. A `did:key` is also refused when its 32 bytes are **not a point on the Ed25519 curve** (RFC 8032 decoding): such a key can never verify a signature. That catches **about half** of mistyped `did:key`s, not all of them: a typo changes the key bytes at random and lands on another valid point about half of the time (about 46% of single-character slips were still accepted when this was measured), and the link is then stored and matches nothing. So compare the whole key with the person, or check that their first signed ask arrives. `did:keri:D<x>` is not asked the curve question; it accepts such a string as it always has, and it can never verify a signature. **The two weak-key refusals are new for `did:keri:D<x>` in this change**: before it, that form checked only the length and the canonical base64url. They are always on, no flag controls them, and a `did:keri` link already stored on one of the 48 encodings stops matching. On the inbound path (parsing a signed request's keyid and looking its link up) a `did:key` costs only the shape check and the weak-key test; the curve check runs when a link is written and for profile claims.

These keyids are understood whether or not any flag is set. They have an effect only for a link an owner created under issuer `did:key` or `did:keri`; the exception is the weak-key refusal above, which changes how `did:keri:D<x>` parses for everyone.

From v2026.11.26 every ask is already signed under the sender's own `did:key`, and there is nothing to set. To sign as a `did:key` on v2026.11.19, put the key's own `did:key` in `kid` of `peers.signingKeyJwk`. A `kid` is used only when it is exactly this key's `did:key` or this key's `did:keri:D<x>`; any other `kid` is ignored. This prints such a key:

```bash
node -e "const {generateKeyPairSync}=require('node:crypto');const A='123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';const k=generateKeyPairSync('ed25519');const pub=Buffer.from(k.publicKey.export({format:'jwk'}).x,'base64url');let n=BigInt('0x'+Buffer.concat([Buffer.from([0xed,1]),pub]).toString('hex')),s='';for(;n>0n;n/=58n)s=A[Number(n%58n)]+s;console.log(JSON.stringify({...k.privateKey.export({format:'jwk'}),kid:'did:key:z'+s}))"
```

From v2026.11.26 the `did:key` an ask is signed under is the **sender's own** ([Linking by invite](#linking-by-invite)), so it identifies one person, and anyone on the box may send a token-less ask. What follows applies to a box key configured by hand and used on v2026.11.19: a `did:key` or `did:keri:D<x>` keyid of `peers.signingKeyJwk` names the box, not one person on it. Link a self-certifying identifier only for a box one person uses. A `kid` changes the keyid of every signed ask the box sends, Portal-token asks included. Since Companion-Memory#3542 (v2026.11.19 and later) a receiver also finds a Portal link that records the key the keyid spells; an older receiver refuses such an ask with `401`.

The peer's owner links you with `createPeerLink`, passing your `did:key` as the subject:

```graphql
mutation { createPeerLink(input: {
  peerHandle: "you@your-host"
  memoryEndpoint: "https://your-box.example/agent/v1"
  peerIssuer: "did:key"
  peerSubject: "did:key:z6Mk…"       # your did:key (on v2026.11.19, your peers.signingKeyJwk kid)
  trustTier: stranger
}) { success peerLink { id peerHandle trustTier } } }
```

`peerSubject` must be one canonical Ed25519 `did:key` that is not a weak key and is a point on the curve. A free-text subject would never match an inbound ask, so it is refused as a bad request when the link is written, and so is a canonical `did:key` or `did:keri:D<x>` subject under any other `peerIssuer` that is not a URL (a mistyped `DID:KEY`, `did:key:` or `did:keri`). A mistyped `did:key` is refused only when the typo lands off the curve, which is about half of the time; otherwise the link is stored and matches nothing, so confirm the whole key with the person or check that their first signed ask arrives. The rules that already govern a sovereign link apply unchanged: with no key recorded on the link the signature is checked against the key the `did:key` spells out; a key the link records **always wins**; a `did:key` link never answers a `did:keri` keyid or a Portal identity, and the reverse.

One key has two spellings, so an owner is not allowed to hold a `did:key` link and a `did:keri:D<x>` link for the same key: otherwise the signer could choose which link, and so which tier, answers. A write that binds the second one is refused with a conflict error. The check is made when a write sets or changes a link's issuer and subject, and it is a read followed by a write with nothing in the database behind it (the unique indexes see the two spellings as two identities), so two writes racing from two tabs or devices can both get through. If that happens the owner can still edit or revoke each link, because an edit that leaves the binding alone is not checked.

To **receive** asks signed this way, the `ask` feature must be on and `peers.memoryEndpoint` (`CI_PEER_MEMORY_ENDPOINT`) must be set; without it every signed ask is refused with a 503. `peers.audience` is not consulted, because there is no bearer token. The peer-egress policy is unchanged: a peer dials this box over `https` on port 443, across the internet or, when the peer sets `peers.allowCgnatEndpoints`, a tailnet, and RFC 1918 LAN ranges stay blocked. Behind the packaged gateway, set `peers.memoryEndpoint` to `https://<host>/api/agent/v1`; see [Where peers can reach this box](#where-peers-can-reach-this-box). From v2026.11.26 the Asks page sends to a link that names the other person's key; in v2026.11.19 the app cannot send a cross-box ask.

### Looking a person up on Local.Pub (opt-in)

[Local.Pub](https://local.pub) gives a person a profile they own with a passkey, followed from Mastodon. `localPubPeerLookup(handle: "name@their-host")` reads that public profile so the owner can see the Companion address and key the person lists on it:

```graphql
query { localPubPeerLookup(handle: "name@their-host") {
  found reason candidate { handle displayName claimedDids companionEndpoint companionDidKey } } }
```

It sends two requests, WebFinger and then the ActivityPub actor it names, through `peerEgressFetch` (https only, no private address, no redirect followed), under one deadline (`peers.timeoutMs`) that covers both requests and the reading of both bodies. It returns what the profile **claims** and writes nothing: no link, no tier, no grant. The handle must be a plain public DNS name (the host is folded to lower case by ASCII letters only, so a Kelvin sign U+212A is refused, and anything else the URL parser would rewrite is `bad-handle`). Only handles whose host serves its own WebFinger and actor work. A Local.Pub domain in "redirect" mode, where the person's own site only forwards WebFinger to Local.Pub, is not supported; the refused redirect is reported as `redirected`. The alias form Local.Pub's own client suggests, `@you.<suffix>@local.pub`, can come back `bad-response`: for the one account examined (2026-11-05) Local.Pub answered it with the person's own-domain subject and an actor on that domain, which the checks below refuse. Use the handle on the person's own domain, as their profile shows it.

What it returns: `displayName`, cleaned by the rule the ask prompts use for invisible characters (the Unicode Default_Ignorable code points and the bidi marks, kept only where an emoji needs a joiner or a variation selector), plus the control characters, the line and paragraph separators and **every tag character** (U+E0000–E007F), so the England, Scotland and Wales flags show as the plain black flag. A lone surrogate is replaced by U+FFFD before anything is stripped, and the cut at 200 characters is followed by another strip, so no joiner is left dangling. Characters that merely look blank but are not in those sets (U+2800, for one) are not removed, so a name can still look empty or misleading. `claimedDids`, the DIDs the actor lists under `alsoKnownAs` (informational: no DID is resolved, and one that can rotate is never used as a key); and `companionEndpoint` and `companionDidKey`, read from a profile field whose **name contains "companion"** (any case) and whose value contains an `https` URL (the person's Companion `/agent/v1` base, with no credentials, query or fragment: a candidate with one is skipped) and/or a canonical `did:key` (from v2026.11.26 the person's own; on v2026.11.19 the `kid` of their `peers.signingKeyJwk`). Both come from the **same** field: the first that holds both, or failing that the first that holds either. They are never assembled from two fields, because the owner links exactly that pair and a retired field listed before the current one would otherwise lend its address to the new key. A person who lists the address and the key in separate fields therefore gives the lookup only the first field's value. That field is a convention of ours, and **the Local.Pub client we examined cannot produce it**. The actor does carry Mastodon-style `PropertyValue` attachments, but the client names them from each pasted link's host (Website, LinkedIn, GitHub, Website for the one account examined), and its link editor takes only `https` links (up to 300 characters, up to six) with no field for a name and no place for a `did:key`. Whether another route can (the Mastodon-compatible write API, another client) is unknown. Both values are claims by the profile's host.

The actor's own Ed25519 key (its FEP-521a `assertionMethod`) is deliberately **not** returned. For the one public Local.Pub account checked on 2026-11-05 it is not a key of the person's DID (it appears in none of the 31 entries of that DID's `did:scid:vh` log or the 4 of its `did:webvh` log), and nothing shows that the person's Companion holds it. A link to a key that no Companion signs with could never match an ask.

To link: confirm the `did:key` with the person out of band (they read it from their own Companion: in v2026.11.19 it is the `kid` of `peers.signingKeyJwk` and no screen shows it; from v2026.11.26 every person has their own `did:key`, which `ci.peer_identity_keys` holds and an invite carries, and a box key set by hand is a different, box-wide identity; no Local.Pub artefact attests it), then link them, naming the `stranger` tier (the mutation's default, written out here because a person introduced by a profile is exactly who it is for):

```graphql
mutation { createPeerLink(input: {
  peerHandle: "name@their-host"
  memoryEndpoint: "<companionEndpoint>"
  peerIssuer: "did:key"
  peerSubject: "<companionDidKey>"
  trustTier: stranger
}) { success peerLink { id peerHandle trustTier } } }
```

If the profile has no Companion field the lookup only found the profile; ask the person for the address and the `did:key`. Internal consistency is checked (the WebFinger subject names the handle, the actor `id` is the URL it was read from, the actor sits on the handle's host); that the person the owner has in mind runs the Companion it names is **not**.

`found: false` carries a `reason`: `disabled`, `bad-handle`, `blocked` (the egress policy refused the URL or the address), `redirected`, `not-found`, `bad-response`, `unreachable`, or `busy` (two lookups already in flight, twenty started in the last minute, or any name lookup still waiting for DNS; all process-wide, and the name-lookup count is shared with outbound peer asks and Portal directory lookups, which use the same egress agent, so a stuck peer-ask lookup also makes lookups answer `busy`). A `busy` answer does not count against the minute.

| | |
|---|---|
| `CI_PEER_LOCAL_PUB_ENABLED=true` | **Off by default.** It gates the lookup only, not the `did:key` keyids above. Off means this box never makes the call: the host in a handle is chosen by whoever typed it, so it is not operator config like `CI_PEER_DIRECTORY_URL`. Also gated by the `ask` feature flag. |

Over MCP the field is labelled an **external read**. Under the default Balanced Autonomy setting and under Hands-off an AI app's call **runs immediately**, up to twenty a minute; it asks only under Cautious and for installed (managed) apps. **The handle is a data channel the caller chooses.** The host part (up to 253 characters) goes into the DNS query and, once the connection is made, into the TLS server name and the `Host` header, and the whole handle (up to about 318 characters) goes into the WebFinger URL. So the host, and whoever runs its DNS zone (an authoritative server alone is enough, even if the connection is then refused), learns more than that this box asked: an AI app steered by untrusted content, a pasted handle or anything else it read, can pass what it has read to a zone the attacker runs. The controls are the flag being off by default, the guarded egress (which limits where a lookup can go, not what the handle says) and the cap below. A box whose AI apps read untrusted content should leave the flag off or run the Cautious dial.

The cap is two lookups in flight and twenty started per minute, process-wide, and none starts while any name lookup is still waiting for DNS. The last rule exists because a timeout does not cancel a stuck name lookup: it keeps one of libuv's two getaddrinfo threads until the system resolver gives up. The count is shared with outbound peer asks and Portal directory lookups (one shared egress agent). Capping at one outstanding name lookup leaves one of the two threads free; a flood of fresh unresolvable names still holds the other for as long as the flood lasts (about six admitted names a minute with the resolver's 10 s), and other lookups in the process can queue behind it only for that one thread.

### What the owner sees

Verification outcomes are **persisted, not merely logged** — `ci.asks` gains `channel_key_thumbprint`, `channel_verified_at` and `channel_covered`, stamped as of arrival so a later key rotation cannot rewrite what signed a past request. `AskType.channel` exposes them, responder-only for the same reason `consentBasis` is: they describe what the *responder's* box checked, and handing them to the asker is a probe into this box's configuration.

The surfaces are a **lock** on every ask and disclosure row, opening a **signature detail modal**:

- `frontend/apps/web/src/pages/AsksPage/ConsentLock.tsx` — four states (`sealed` / `consented` / `pending` / `open`), each carried in text beside the icon.
- `.../ConsentDetailModal.tsx` — consent, channel and collection as three separate sections, with each covered component rendered beside *the thing it protects*.
- `.../consentProvenance.ts` — the pure vocabulary, unit-tested.

Two rules the components are built around, both in `consentProvenance.ts`:

- **Weakest wins.** A signature proves who asked, not that they were allowed to, so an undecided ask reads *Awaiting you* even when it arrived signed. The lock never rounds up.
- **The common case is not a warning.** A local ask never crosses a network, and an unsigned peer ask is the ordinary case wherever signatures are not required, so *Consented* is the honest reading of most disclosures and is rendered as a plain badge. A UI that painted the ordinary case as a problem would teach people to ignore it.

`ci.ask_audit` does **not** carry channel provenance, so a Disclosure History row says the channel was *not recorded* rather than rendering a null as "unsigned" — asserting a fact nobody checked. Carrying it into the audit is the follow-up.

Full protocol reference, with the verification-order chart and the threat table: `CI-Engineering/projects/decentralized-trust-graphs/SIGNATURES.md`. User-facing guide: [Asking Other Companions](https://docs.ci.computer/docs/companion-memory/asking-other-companions).

**Not yet:** for a Portal-token ask the key is a *second factor*, not the identity, and only when a signature is offered or `peers.requireHttpSignature` is on (the switch is on by default from v2026.11.26). Downstream routing still resolves a link by `(issuer, subject)`. Making the thumbprint primary and the Portal token an optional attestation — UMA's `FLOW.md` result, that the owner's policy is identical under every identity regime — needs the thumbprint threaded through `PeerAskService`, and is the follow-up. Our consent code already agrees with that direction: nothing in `grantMatch.ts` or `policy.ts` mentions an issuer.

### The token

**From v2026.11.26 `peerAccessToken` is optional,** and the web app sends none (`ci asks send-peer` still requires one): every ask is signed with the sender's own key, which is all a peer linked by invite needs. `sendPeerAsk` takes a `peerAccessToken` — a Portal-issued token whose audience is the **peer** box. In v2026.11.19 it is a **non-nullable** field on `SendPeerAskInput`: until Portal token exchange (RFC 8693) lands, the *caller* must supply it, and this box never mints, exchanges or caches one. The rest of this section describes the v2026.11.19 rules, which in later releases apply only when `OutboundAskService` has no per-person identity service wired (hand-built tests). The peer verifies that binding on receipt, which is what stops a token for one box being replayed at another. An empty or blank `peerAccessToken`, or one that starts with the word `keri` in any case (the word a peer reads as no token), is sent as no token: the ask goes out signed with this box's key alone (`peers.signingKeyJwk`), which only the box's administrator may do. On a box with no signing key such a send is refused with `A peer access token or signing key is required`; on a box with one, a send from any account but the administrator is refused with `A peer access token is required`.

## Status

**Δ 2026-11-19 — linking by invite.** Each person has their own key; two people link with one code; both sides check each other's keys; safety codes, key rotation and unlink notices keep both ends in step; answers that arrive later are collected on their own; signatures are required by default; and a Memory installed from Companion Hub v0.3.15 or later can take part once it has a public address. These are in v2026.11.26. See [Linking by invite](#linking-by-invite). Not yet run between two real boxes.

**Both directions work, including the return trip — given a link and a token (from v2026.11.26 a link made by invite needs no token).** A box can receive, gate, and answer a federated ask; can compose and send one; and the responder serves an approved answer on the collect route. Peer-link management and the ask UI's route both landed (see the Δ note under Known limitations). The *asker's* half of that return trip is a service method (`pollForAnswer`) that nothing calls in v2026.11.19 and that v2026.11.26 calls from `collectPeerAnswer` and the collection cron — see the Δ below.

**Δ 2026-09-06 — measured between two real boxes, not the loopback harness.** Outbound egress into a tailnet works through the real `PeerAskClient`, and every inbound gate up to and including token verification passes over real TLS against a real remote JWKS. Two things stopped a complete round trip, both detailed under [Federating two REAL boxes](#federating-two-real-boxes-end-to-end). **The first is now fixed:** `peer_links.peer_issuer` / `peer_subject` are writable through `createPeerLink` / `updatePeerLink` and `ci peers add|update`, so a link created the supported way can match an inbound ask — see [Binding a link to the peer's identity](#binding-a-link-to-the-peers-identity). The second remains: the peer access token is still passed in by hand, because CI-Portal ships a peer directory but no token exchange. Also fixed on the way through: the inbound rate limiter built its `ConsumptionStore` key with NUL separators, which Postgres rejects — a `500` on **every** inbound ask and collect for any box on the default store, ahead of any policy.

**Δ 2026-09-07 — the full ask lifecycle now runs between the two real boxes, and all four consent outcomes were driven live.** `auto`, `review`, `decline` and a disclosure `ceiling` were each exercised from Bob's real `sendPeerAsk` over real TLS into a tailnet, and verified in the databases on **both** boxes — the tables and raw payloads are under [The four consent outcomes, driven live](#the-four-consent-outcomes-driven-live). The identity binding this needed was written through the real GraphQL API (`updatePeerLink` with `peerIssuer` / `peerSubject`), not by hand-written SQL. Two gaps remain and are now stated precisely, with what each one costs, under [What a real operator still cannot do](#what-a-real-operator-still-cannot-do): CI-Portal still has **no token minting endpoint**, so the peer access token was minted from the repo's checked-in fixture key; and `OutboundAskService.pollForAnswer` had **no caller anywhere** at the time (still true in v2026.11.19; v2026.11.26 has callers), so the reviewed answer had to be collected by hand with `curl` and Bob's own row stayed `delivered`.

Still open (that list is the 2026-09-07 one; from v2026.11.26 the collect button and the composer's cross-box send exist, as `collectPeerAnswer` and `sendPeerAsk`, and the page has had a grant-creation control since v2026.11.19 or earlier): a tool written for MCP clients to drive asks directly (none is hand-written; whatever the generic GraphQL tools expose is described in the MCP documentation), and Portal token exchange so a Portal access token is minted rather than passed in.

## See also

- **The reference document:** [`asks-system-guide.md`](asks-system-guide.md) — the consent
  model in full, the ask lifecycle with the tables written at each step, the deliberate
  privacy properties and their reasoning, how to run everything, and the current gap list.

- Design: `CI-Engineering/projects/decentralized-trust-graphs/` (PRD · ARCHITECTURE · ROADMAP · USE-CASES · UX)
- A second door onto this pipeline, authenticated by an in-band proof instead of an HTTP signature: [`trust-tasks.md`](trust-tasks.md)
- The intra-box ask this inverts: [`saved-search-sharing.md`](saved-search-sharing.md)

<!-- sources: re-verified against memory-rel (v2026.11.26) and memory (main fcb0e9d4), peers domain identical in both: backend/apps/api/src/domains/peers/controllers/PeerAskController.ts (authenticate, assertSignature, 503 and 401 messages) and PeerExchangeController.ts (four exchange routes); services/OutboundAskService.ts (askerHandle, credentials, recipient, collectOpenAnswers, COLLECT_BATCH, COLLECT_PER_LINK), PeerAskService.ts (resolveLink), PeerIdentityService.ts, PeerInviteService.ts, PeerNoticeService.ts, PeerSignatureService.ts, PeerAskClient.ts, PeerLinkService.ts (findActiveByKeyThumbprint, no writer of peer_key_jwk); inviteCode.ts, safetyCode.ts, peerRequest.ts; cron/PeerAnswerCollectionCron.ts; domains/graphql/resolvers/AskResolver.ts (collectPeerAnswer), types/PeerLinkType.ts (linkedByKey), types/AskInputs.ts; domains/trust-tasks/TrustTasksService.ts (admits); config/default.json and configuration.ts (peers.requireHttpSignature), custom-environment-variables.json; db/postgres/migrations/20261119181248 and 20261119183221; frontend/apps/web/src/pages/AsksPage/composeRecipients.ts and PeerManager.tsx; backend/apps/cli/src/commands/asks/sendPeer.ts; docker-compose.production.yml. v2026.11.19 tag: services/OutboundAskService.ts (askerHandle from peers.handle only, pollForAnswer has no caller outside its spec), PeerAskController.ts (signedTargetUri). hub-rel (v0.3.16): packages/backend/src/modules/auth/auth.controller.ts (FORWARD_AUTH_APP_PUBLIC_PREFIXES, isMemoryProviderHost), modules/apps/app.helpers.ts (APP_PUBLIC_URL). Companion-Hub tags: v0.3.15 has /api/agent/v1 in FORWARD_AUTH_APP_PUBLIC_PREFIXES (auth.controller.ts:216), v0.3.14 does not (:204). CI-Marketplace origin/main fdde7380: apps/ci-memory/docker-compose.json and config.json -->
