# 41 — Mail

Issue [#132](https://github.com/hrustalq/knowledge/issues/132). Outbound email
for the auth flows and for the notifications addressed at a person by name.

Before this, the platform could not send mail. A password reset wrote its link
to the API log and the operator passed it on, signup never checked the
address, and an admin-created account with no password could only be claimed
through that same logged link. Notifications reached nobody who wasn't
looking at the app.

## What is sent

| Mail                      | When                                                           | Link                                     |
| ------------------------- | -------------------------------------------------------------- | ---------------------------------------- |
| Confirm your email        | signup; `POST /v1/auth/resend-verification`                    | `/verify-email?token=kv_…`               |
| Reset your password       | `POST /v1/auth/forgot-password`                                | `/reset-password?token=kr_…`             |
| Reset after a closed registration | Same endpoint after rejection, expiry or withdrawal | `/reset-password?registration=1#kr_…` |
| You have been invited     | an admin creates a user with no password                       | `/reset-password?token=kr_…&invite=1`    |
| Workspace invitation      | a workspace admin chooses an address and fixed role             | `/auth/invitation#ki_…`                  |
| Your password was changed | reset, change-password, an admin's password override           | `/forgot-password` ("if this wasn't you") |
| Access request update | Registration, workspace creation, membership or role request changes | Home, the console queue or workspace Access |
| Mentioned / review / assigned | a notification row with reason `mention`, `review-requested` or `assigned` | the page or merge request        |

Messages for existing accounts are rendered in the recipient's `users.locale` (en, ru) from
`src/i18n/{en,ru}/mail.json`, as text and HTML from one source
(`mail/mail.templates.ts`). Signup now stores the request's language in
`users.locale`, and an admin-created account takes the admin's, so the first
mail can be read.

## Shape

```
API (auth flow, users, announce)          worker
  MailProducer.enqueue ──► BullMQ "mail" ──► MailProcessor ──► MailTransport ──► log | SMTP
```

- **The API enqueues, the worker sends.** `MailQueueModule` (producer) is
  imported by `AuthModule`, `UsersModule`, `WorkspacesModule` and `EventsModule`;
  `MailWorkerModule` (processor + transport) only by `worker.module.ts`. One
  process holds an SMTP connection.
- **Queued, never inline.** Besides retries (5 attempts, exponential backoff),
  this keeps SMTP latency out of the request, so `forgot-password` takes the same
  time whether the account exists or not.
- **The enqueue never throws** into its caller (the `ActivityService.record`
  contract). A signup does not fail because Redis blinked; the person can ask for
  the link again.
- **The recipient is resolved at send time.** A job identifies a user,
  notification or workspace invitation. A workspace invitation resolves its
  original address from the token hash, skips expired, revoked or accepted
  links and uses the sender's language for a new address. The processor reads the address, the
  language and whether the account is still enabled when the message leaves.
  Tokens do travel in the job, because only their hash is stored. Failed jobs
  are dropped after a day so tokens don't sit in Redis.

### Access request updates (#2025)

Deploy `20271227130000_request_notifications` before the API and update
mail workers before starting the new producer. An insert trigger on
`onboarding_request_events` writes one notification per event and recipient
in the grant transaction. It covers older writers and credential-time expiry.
An existing decision stays in history without generating retroactive mail.
The applicant and current reviewers receive updates. Reviewers who made
the decision are excluded. Only the current state appears as unread.
Deleting a request cascades through its events and notifications.

Every 30 seconds the API settles overdue requests independently of mail
delivery, including while a Redis enqueue is stalled. It leases up to 100
eligible notifications for five minutes. A missed enqueue becomes eligible
again. BullMQ removes exhausted jobs to free their IDs for the next lease.
Jobs contain just the template and notification ID. The
producer and worker both check the current event, active verified recipient,
local or platform reviewer authority and workspace directed-email preference.
After reapplication or admission by invitation, a delayed decision email for
an older registration cannot reach the applicant.
`MAIL_NOTIFICATIONS_ENABLED=false` stops dispatch. A message gives the
state and a link. Justifications, decision reasons and questionnaire
answers stay out of the job and email.

A guarded claim before sending suppresses concurrent workers and replay
after success. Reported transport failures release the claim for retry.
SMTP cannot guarantee exactly-once receipt across an ambiguous relay
failure. A worker crash after claiming can lose the email. The in-app
notice remains available. On rollback stop the producer first, drain
`request-update` jobs before downgrading workers, and keep the additive
table and trigger in place.

### Transport

`MAIL_TRANSPORT=log` (default) writes each message, links included, to the
worker log and opens no socket. Dev, CI and `make api-schema` behave as before,
and an operator with no relay still has the link: it is in the worker log now
instead of the API log.

`MAIL_TRANSPORT=smtp` sends through `MAIL_SMTP_URL` with nodemailer (`smtps://`
implicit TLS on 465, `smtp://` + STARTTLS on 587). Credentials go either in
the URL's userinfo, URL-encoded, or in `MAIL_SMTP_USER` / `MAIL_SMTP_PASS`
verbatim beside a credential-free URL (`smtps://smtp.timeweb.ru:465`), which
lets the URL stay a plain variable in the GitHub `production` environment.
Both at once refuses to boot: nodemailer would silently prefer the URL's.
SMTP rather than a vendor API because every provider speaks it, so changing
provider is an env change. The worker checks the relay at boot (connect +
auth, nothing sent) and logs the result without failing. On a network that
cuts connections by server name, as the production Mac mini's does, a blocked
relay otherwise shows up only as mail that never arrives.

`make mail-test to=<email>` (or `node dist/scripts/send-test-mail.main.js --to`
inside the api container) sends one message **synchronously** and prints the
SMTP error if any. A queued test would only prove Redis.

Locally, `make infra-up-mailpit` starts Mailpit on loopback: point
`MAIL_SMTP_URL` at `smtp://localhost:1025` and read mail at
`http://localhost:8025`.

## Email verification

- `users.email_verified_at` is null until the address is proven. **Any**
  followed link proves it: a `kv_` verify link, a reset or an invite.
- `email_verification_tokens` stores the SHA-256 and the **address the link was
  sent to**. A token verifies only while that is still the account's address,
  so a link minted before an address change cannot verify the new one.
- Redemption is one guarded `updateMany` on `used_at`. A double click spends the
  token once, and the second click succeeds quietly because the account is
  already verified.
- Resend refuses (429) within 60 s of the last link.
- The migration backfills `created_at` into every existing account: they were
  trusted as they were, and leaving them null would have put a banner on
  everyone. Under strict mode it would have locked them all out.

### Strict mode

When the [stored access policy](../architecture/06-auth-acl.md#independent-platform-access-policy-2014) requires verification, `AuthGuard` refuses an unverified
**session** with `403` and `details.reason: 'emailUnverified'`, except on
`@UnverifiedOk` routes. These include profile access, sign-out, resending
verification, and checking or withdrawing the caller's platform application.
The verification link itself is public. The live
WebSocket applies the same `TokenAuthService.blocksUnverified` predicate and
closes with 4403. API keys keep their own restrictions. Only an eligible
direct signup can receive a deferred default membership when the address
is first proven. An invitation keeps its own grant.

[Registration applicants](../architecture/06-auth-acl.md#registration-and-workspace-creation-requests-2021)
have a narrower session even with strict mode off. While pending they can
verify, check status, withdraw and sign out. After withdrawal, rejection or
expiry, the mailbox owner can use a fresh reset link to
[reapply or recover access for an invitation](../architecture/06-auth-acl.md#recovering-a-closed-registration).
Email verification and password reset alone grant no access.

The web holds a gated account on `/verify-email` (router guard on
`auth.verificationPending`) and opens no SSE or socket. From there, the
person can request another link or sign out. When confirmation is optional,
members see a dismissible banner with a Resend button. People without a
workspace can choose **Confirm your email** on the welcome screen. They
can also use Profile and any enabled personal Notes while waiting. Finding
workspaces requires a confirmed address in either mode.

## Recovering a closed registration

Choose **Forgot password?** on the login screen and enter the address used
for registration. The public response is the same for every address. Pending
applicants receive no reset link. For a closed application the worker checks
the live reset row and the address bound to its purpose before mailing the
link. Only the `registration=1` display hint goes in the query. The address,
request ID and stored purpose stay out of the link. The proof travels in
the fragment, keeping it out of page requests, referrers and navigation
tracking. The web removes it before routing and keeps a copy in the tab’s
session storage for reloads.
A new visit without the fragment cannot reuse it. Redemption or leaving the
form clears the copy, including when the browser caches the page for Back
navigation. If storage is blocked, reopen the email link after a reload.
If a session is active, sign out before using the link. You can retry a failed
sign-out without spending the link or changing the password.

The link works once. Before submitting a new password, choose one of two paths.

- **Apply again** takes the matching email, display name, new password and
  optional justification. The form sends the link token as `resetToken` to
  `POST /v1/auth/registration-requests`. This opens a new pending request.
  The status screen lets the applicant check the result, withdraw or sign out.
  If the response was lost, try signing in with the new password to check
  status. Request a fresh link if the old one expired.
- **Only reset my password** uses the ordinary password reset endpoint.
  Open the workspace invitation and sign in to review the grant. Accepting
  it requires explicit confirmation. A pending application blocks this
  path until it closes.

The API checks the proof and current policy for each submission. Editing the
link hint confers no rights. The web keeps the request ID in memory from the
session response. After a reload a restricted `/v1/me` response carries no ID,
so sign in again to check status. The invitation can still be reviewed by an
eligible recipient with that session.

## Password setup invitations

`POST /v1/users` without a password mints a `kr_` token with
`password_reset_tokens.purpose = 'invite'` and `AUTH_INVITE_TTL_HOURS` (72),
and mails it. It is redeemed by the ordinary `POST /v1/auth/reset-password`, so
there is no second redemption path to keep correct. `purpose` selects the
mail, the TTL and the page heading (`?invite=1`). Accepting an invitation
sets a first password, skips the "password changed" notice and never grants
the default membership reserved for direct signup.

## Workspace invitations

A workspace administrator can send a separate, email-bound invitation from
**Settings → Access → Invitations**. The link uses the same lifetime as
password setup. It can prove a new account's address during invited signup,
but cannot reset an existing password. Opening it never grants a role.
See [workspace invitations and rollback](../architecture/06-auth-acl.md#workspace-invitations-2023).

## Notification mail

`EventsPublisher.announce` is where both notification doors (docs/features/22)
already hand over their deliveries, so it is where they reach the mailer too.
Only the directed reasons are queued (`MAILED_REASONS`). A watch is a
subscription to news, and news belongs in the inbox; being named is the
interruption. Every other `notify` call site uses `owner` or `author` and is
not mailed.

**One email per inbox row.** The processor claims `notifications.emailed_at`
with one guarded `updateMany({ where: { id, emailedAt: null } })` before
sending, and releases it if the send throws, so the BullMQ retry can claim it
again. That gives at most one email per row, and at least one while retries
last. A row that coalesces later (five more replies to a thread that named you)
is already claimed and sends nothing more. Once it is read, the next event opens
a fresh row, which can mail again. The job id `notification-<id>` collapses a
double `announce` while the first job is still queued. The migration stamps
every pre-existing row as mailed, so history is never sent.

Skipped, decided at send time:

- `MAIL_NOTIFICATIONS_ENABLED=false` (operator switch; auth mail unaffected);
- the row was already read in the app;
- the recipient is disabled or their address is unverified;
- `notification_preferences.email_directed` is false (toggle under
  `/settings/notifications`, default on, sparse like the rest of that row);
- a muted category: already dropped by `deliver()` before a row exists.

The link mirrors the directed branches of the web's `notificationLink`: the
merge request on the thread that named you, else the page, else the inbox.

## Not here

- Digests for watch-driven notifications (page edits, workflow results).
- Changing the email address, magic-link login, new-sign-in alerts.
- Bounce and complaint handling; inbound mail.
- Picking a provider and SPF/DKIM for the `MAIL_FROM` domain. That is operator
  work, listed in the changelog's Operations section.
