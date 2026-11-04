# Remote identity and authorization — idea, not current implementation

DSH remains the sole authority for agent Sessions, history, tools, approvals and execution. The gateway may own users, browser login sessions and access grants, but never a second canonical chat store. The current rollout keeps one shared token; the following is a future design proposal, not a shipped capability.

## Separate identities

- A user identifies the human permitted to access the gateway.
- A browser login session identifies an authenticated device/tab, not ownership of a DSH Session.
- A DSH Session is the canonical conversation. Read-only attachment never creates or takes exclusive ownership of it.
- A connector uses a separately enrolled machine identity. Browser credentials must not register a runtime, and runtime credentials must not sign in a user.

## Proposed user login

Prefer Passkeys/WebAuthn with multiple credentials per user. Bootstrap the first administrator through a short-lived one-time code; admit later users by invitation. Provide offline recovery codes. Add OIDC only when an existing identity provider is needed. Shared-token access should be a bounded migration path, not permanent multi-user authorization.

Store opaque, hashed browser-session identifiers server-side, with Secure/HttpOnly/SameSite cookies, CSRF and strict Origin checks. Login state survives gateway replacement. Add absolute and inactivity expiry plus per-device and all-device revocation. Logout closes only the user's gateway sockets; DSH work continues. SQLite on a persistent volume is a possible single-instance initial implementation, not a committed database choice.

## Runtime grants

Start with per-runtime grants rather than detailed per-Session ACLs:

- Read: runtime Session lists, history and live output.
- Control: additionally send, stop and choose the Session model.
- Approve: separately allow current one-shot tool approval answers.
- Admin: manage users, runtime ownership and credentials.

Enforce grants on every gateway operation. Keep the connector's narrow allowlist and DSH tool authorization. Sending a prompt must not automatically grant filesystem/shell approval rights. Enroll each runtime with a one-time token and rotatable machine credential stored in DSH Credentials; bind the claimed runtime ID to its enrolled identity.

## Session and device behavior

Multiple devices may observe the same Session without exclusive ownership. Switching UI Sessions detaches only the old subscription. Uncertain mutations are never replayed; read-only reconnect reattaches canonical state. Approval answers bind runtime, Session and current decision identity; duplicate/stale answers cannot create a new decision.

Namespace draft/selection storage by user identity so account switching cannot reveal another user's draft. Keep tokens and approvals out of browser storage. Expired login preserves selection/draft for reauthentication by the same user. A compact account section in the bottom information popover can show user, runtime, grants, device management and logout without persistent explanatory chat text.

## Possible stages

1. Make current token login durable and mobile reconnection read-only and automatic.
2. Separate connector/browser credentials, add users/Passkeys/invitations and runtime grants.
3. Add device revocation and bounded audit metadata for send/stop/model/approval actions, excluding prompt bodies, tool contents and credentials.

Session-specific grants and OIDC are deliberately deferred until a concrete need exists. This proposal does not authorize enrollment, token rotation, a DSH runtime restart or schema migration.
