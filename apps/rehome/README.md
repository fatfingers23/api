# colibri-rehome

Moves a Colibri Space whose AppView is gone to an AppView you run.

When the AppView that manages a Space is down for good, the Space is dark: its PDS asks that AppView for every credential and gets no answer. `colibri-rehome` inspects the Space on its PDS, asks the new AppView ("B") to take it over through `social.colibri.beta.community.takeOver`, and checks the result. The old AppView is "A".

## What you need

- The Space must be an account you control. You need its handle or DID and its **full account password**. An app password is refused by every `com.atproto.space.*` call (`InvalidToken: Bad token scope`), so it does not work for the Space account.
- Your own account, which must be an owner or administrator of the Space (a role with the owner flag or the administrator permission). Its **password or an app password** works: an app password can get the service token this tool needs.
- The DID of B, whose DID document lists a `#colibri_appview` service, and B must run a build that has `takeOver`.
- Spaces "hosted by Colibri" (an account whose password only the old AppView holds) are not covered: you cannot sign in as them. Move those out with `handOverHost` while the old AppView is still up.

## Running it

From the repository root, after `pnpm install`:

```
pnpm --filter @colibri-social/rehome build
node apps/rehome/dist/index.js --help
```

or `colibri-rehome ...` where the package's `bin` is linked.

Logins come from the environment, or are asked for with a prompt: identifiers (public handles or DIDs) are prompted visibly, passwords are hidden. They are never accepted as flags, and the tool never prints them.

| Variable                  | What                                                                              |
| ------------------------- | --------------------------------------------------------------------------------- |
| `REHOME_SPACE_IDENTIFIER` | The Space account's handle or DID                                                 |
| `REHOME_SPACE_PASSWORD`   | The Space account's full password                                                 |
| `REHOME_OWNER_IDENTIFIER` | Your own handle or DID (`takeover --apply` only)                                  |
| `REHOME_OWNER_PASSWORD`   | Your own password or an app password (`takeover --apply` only)                    |

`<space>` and the owner identifier can be a handle or a DID. Handles are resolved with the repository's `IdentityResolver` (DNS or `/.well-known/atproto-did`), the PDS from the DID document. `--plc-url` (default `https://plc.directory`) points it at another PLC directory.

Exit codes: 0 done (for `takeover`, also "moved, still indexing"), 1 refused, outcome unknown or `verify` found problems, 2 usage error.

## Before you move

Do these first. The tool refuses `--apply` until you say you have done the password change (`--password-changed`), and asks you in a terminal.

1. **Change the Space account's password.** The old AppView holds the old password and uses it on startup to write to the Space (it rewrites `community.host` and role records). Changing it means a restarted old AppView can no longer sign in. atproto has no call that changes a password with the old password. Use the emailed reset (`com.atproto.server.requestPasswordReset` then `resetPassword`, or the reset link on your PDS's account page). This tool does not automate it.
2. **Revoke the Space account's app passwords.** A password change does not revoke app passwords: a new login with one still works. An app password cannot call the Space endpoints, but it can still write public records such as `community.host`. `takeover` lists the Space account's app passwords (name and creation date) so you can see them.
3. **If the old AppView may still be running, wait two hours after the change.** A password change revokes refresh tokens, but an access token the old AppView already holds keeps working until it expires, up to about 120 minutes, writes included. An old AppView that is really down has to sign in again when it returns, and that fails after the change.
4. **OAuth grants are not revoked by a password change either.** If the old AppView was given access through the host sign-in (OAuth), that grant keeps working. Check the account's sessions or connected apps in the account settings of the PDS, if your PDS offers that page, and revoke the old AppView. If the PDS has no such page, ask its operator. This was checked against the PDS source (it does not clear OAuth sessions on a password change), not against a live OAuth grant.
5. **A password change is no defence if the old AppView holds the admin password of the PDS that hosts the Space account.** That is the normal case for a community that was created on the old operator's PDS, rather than brought with its own account. An old AppView that comes back answers a rejected login by resetting the account's password through the PDS admin API, and resumes writing. Either move the account to a PDS you control first (`handOverHost` while the old AppView is still up, or a standard atproto account migration), or accept that risk.
6. **Check the categories.** `inventory` lists each category and says whether it carries permission overrides. If any does, read "Known gaps" below before you move.

## Commands

### `inventory <space>`

Read only. One line per space (its type, policy type and the app managing it), then the `community` and `community.host` records, then one line per category in the configuration space saying whether it carries permission overrides. If any does, a warning names those categories (see "Known gaps").

```
$ colibri-rehome inventory did:plc:example
Space did:plc:example
  at:space/did:plc:example/social.colibri.beta.community.profile/self  type ...  policy com.atproto.managedspace.policy  managed by did:web:old.example#colibri_appview
  ...
community record: managingApp did:web:old.example, name "My community"
community.host record: managingApp did:web:old.example
This account is a community Space.
Categories:
  "Text channels" (3lk...)  no permission overrides
  "Staff" (3lk...)  carries permission overrides
Warning: this category carries permission overrides: "Staff" (3lk...).
  ...
```

On an account that is not a community it says so (`This account is not a community Space ...`) and exits 0.

A category counts as carrying permission overrides when its `permissionOverrides` list is not empty or, while that field is absent, when it sets one of the older `ownerOnly`, `allowedRoles`, `allowedMembers`, `visibleToRoles` or `visibleToMembers` fields.

### `takeover <space> --to <appview-did> [--apply] [--password-changed] [--accept-category-override-risk] [--allow-insecure-appview]`

Without `--apply` it prints the plan and changes nothing, and does not call B. It does read B's DID document, to say where the login would be sent.

```
$ colibri-rehome takeover did:plc:example --to did:web:b.example
Warning: the Space account has 1 app password. App passwords survive a password change.
  old-appview  created 2026-12-18T13:45:17.089Z
Revoke any the old AppView could hold, in the account settings of the PDS that hosts the Space account.
Space did:plc:example would move to did:web:b.example.
Would repoint 12 managed policies to did:web:b.example#colibri_appview:
  ...
Left alone, because they are not managed by an AppView (member or personal policy):
  ...
community record: would change managingApp from did:web:old.example to did:web:b.example
community.host record: would change managingApp from did:web:old.example to did:web:b.example
Categories:
  "Text channels" (3lk...)  no permission overrides
The Space account's login will be sent to https://b.example
This was a plan only. Nothing was changed. Add --apply to take the Space over.
```

The endpoint is the `#colibri_appview` service in B's DID document. The login is sent only to an `https` endpoint, or to plain `http` on `localhost`, `127.0.0.1` or `[::1]`. Any other plain `http` endpoint is refused before anything is sent, unless you pass `--allow-insecure-appview`. The plan warns about it.

With `--apply --password-changed` it signs in to your PDS, asks it for a service token (audience `<appview-did>#colibri_appview`, method `social.colibri.beta.community.takeOver`), and posts the Space's login to B's `takeOver`, waiting up to five minutes for the answer. What you can see then:

- `Moved.`: B took the Space over and has indexed it. Exit 0.
- `Moved. ... still indexing`: B answered `IndexingPending`. The takeover completed on the PDS and B is still indexing the Space, so it may not show it yet. Exit 0. Run `verify` shortly.
- `No answer came from ...`: the request failed or timed out with no answer, so the outcome is unknown. Exit 1. Running `takeover --apply` again is safe; check with `verify`.
- `... refused the takeover: ...`: B's error name and message (`CredentialsRejected`, `IdentityMismatch`, `NotACommunity`, `Forbidden`, `SpacesUnsupported`, `UpstreamFailure`, ...). Exit 1.

Running it again is safe: `takeOver` converges and an already moved Space changes nothing.

`--apply` without `--password-changed` refuses and explains why. In a terminal it asks instead.

`--apply` refuses while any category carries permission overrides, before anything is sent, unless you pass `--accept-category-override-risk`. Read "Known gaps" first.

### `verify <space> --expect <appview-did>`

Signs in as the Space account and exits 1 if any managed policy, the `community` record or the `community.host` record names another app, or if B's `getCommunity` does not answer for the Space.

```
$ colibri-rehome verify did:plc:example --expect did:web:b.example
Every managed policy, both records and getCommunity name did:web:b.example.
```

It checks the spaces the PDS lists. A space that no longer exists on the PDS is not listed, so `verify` cannot see it or report it.

## What it does not recover

- Invite codes, which lived only in the old AppView.
- The hosted ("polyfill") repos and blobs of members whose PDS does not serve spaces.
- Takeover through the OAuth host sign-in (`authorizeHost`). It is password only.
- Bridges: their registration records live in the Space and B indexes them like any record, but whether they do anything depends on B's own bridge setup. `takeOver` neither deletes nor disables them.
- Client UI and voice.

## Known gaps

- **Categories with permission overrides can change what history B shows.** Until B has swept the Space's configuration space, a channel has no category scope on B, and the `category` records arriving later do not make B judge earlier messages again. So on a Space whose categories carry permission overrides:
  - a past message that was allowed only through a category override can be refused on B for good, and is then missing from B's index;
  - a past message the old AppView refused because of a private category can be admitted on B, and shown.

  Check before you move: `inventory` names the categories that carry overrides, and `takeover --apply` refuses while any does unless you pass `--accept-category-override-risk`.
- The old AppView's own index still treats the Space as local until it syncs the rewritten `community` record.
- The plan assumes B has no `APPVIEW_DID_ALIASES`. A policy naming one of B's aliases is shown as one to repoint; `takeOver` on B itself treats aliases as B.

## What was verified

Against `pds:0.4.600`, `apps/appview/test/integration/takeover.test.ts` moves a Space from one AppView to another and checks that:

- once the old AppView stops, the Space is dark: a member cannot get a credential;
- after the password change and `takeOver` on B, every managed policy, the `community` record and `community.host` name B, and the `community` record is otherwise unchanged;
- B's index matches the old one: channels, the thread, roles, members and message history;
- members get credentials again, read history through B and post, and B indexes the new messages;
- the old AppView coming back writes nothing, both when its stored password no longer works and when it runs a release that checks which AppView manages the Space;
- taking over again changes no policy and no record;
- a discoverable Space keeps its public profile space; a caller who is only a member is refused with `Forbidden`; a wrong password is refused with `CredentialsRejected` and leaves no stored credentials;
- this tool's `inventory`, `takeover --apply` (with an owner app password) and `verify` work against a moved Space, and print no login.
