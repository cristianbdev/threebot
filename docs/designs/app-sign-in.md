# Signing in to the phone app through the browser

Google refuses to sign anyone in inside an app's own web view. A gateway behind Cloudflare Access with Google as its login therefore can't be opened in the Android app, which is a web view. This design signs in through the phone's browser, where Google works and the person may already be signed in, and hands the session to the app. The app never pretends to be a browser.

## How it works

1. The app notices that its page was sent to `*.cloudflareaccess.com`. Instead of that page it shows its own screen with a six-character code and **Continue in browser**. The same screen is in the ⋮ menu, for gateways with a password.
2. Tapping it makes a one-time P-256 key pair. The app saves the private key and the gateway's origin in its private storage for at most ten minutes, and opens `https://<gateway>/auth/app?app=android&key=<public key>` in a Custom Tab of the default browser. Cloudflare Access protects that address like every other, so the browser signs in first if it has to.
3. The gateway's page names the gateway and the account, and shows a code worked out from the public key. It is the code the app showed. Nothing happens until the person taps **Continue**. If the gateway uses its own password and the browser isn't signed in, the page asks for it first.
4. The tap is a same-origin `POST /auth/app`. The gateway encrypts the session to the app's public key and returns an address that opens the Threebot app, and only that app, with the encrypted result.
5. The app decrypts it, asks the gateway whether the session works, and only then puts it in its own cookie store for that gateway's origin. The private key is deleted.

Signing in again takes three taps and no typing, because the browser normally still has the person's Cloudflare or Google session.

## What is handed over

**Cloudflare Access.** Only Cloudflare can issue a session that Cloudflare accepts, so the app gets the browser's own `CF_Authorization` token for this one application. It is a signed token with an expiry, set by the Access application's or policy's session duration (24 hours unless changed). The gateway takes it from the `Cf-Access-Jwt-Assertion` header or the cookie, and hands it over only if it is valid for the request. A gateway that hasn't been told about Access (`CF_ACCESS_*`) can't check the signature. It then passes on a token it was sent, for Cloudflare to judge, next to its own session. The account-wide token on `cloudflareaccess.com`, which could open other applications, never reaches the gateway or the app.

We looked for something shorter-lived or easier to revoke. Access's managed OAuth gives 15-minute tokens, but as bearer tokens, which a web view can't attach to every image, script and WebSocket of a page. Service tokens are made for machines and don't say who is asking. So the Access token it is. It can't be revoked on its own: revoking the person's or the application's sessions in Cloudflare ends it, and **Forget server** deletes the phone's copy.

**Threebot's password.** The app doesn't get the browser's cookie. The gateway issues a new session with its own random id, which ends no later than the browser's. **Forget server** and signing out in the app revoke that id on the gateway. Revoking also drops the gateway's open live connections, which reconnect if they still may. Changing the password still ends every session.

**The binding cookie.** Access applications can turn on a binding cookie, `CF_Binding`. Cloudflare then refuses a `CF_Authorization` token without its partner, and never shows that partner to the gateway. That is the protection working as intended, so the app doesn't try to get around it. The check in step 5 fails, nothing is stored, and the app says which setting is the reason. Cookies being HttpOnly doesn't matter, because no page script reads them.

## Threats

- **Another app claims `threebot://`.** The gateway's answer is an `intent:` address with a fixed package name, `dev.threebot.mobile`, which Android delivers to that package only. The app and the page can't choose another name. If another app got the result anyway, it couldn't decrypt it.
- **A malicious link or web page starts the flow.** It can open the page with its own key, but the session goes to the Threebot app, which doesn't have that key and ignores it. The attacker sees nothing. The page can't be framed, so a tap can't be borrowed, and its button only works after a moment.
- **A malicious app starts the flow and hopes the person taps through.** Same result. The code on the page also doesn't match anything the Threebot app shows, and the page says to stop in that case.
- **Replay.** The gateway answers each key once. The app uses a private key once and for ten minutes at most, and the result is useless without it.
- **Wrong gateway.** The origin and both public keys go into the encryption key, so a result made for one origin can't be opened for another. The app stores cookies only for the origin it started with, and only if that is still its gateway. Only two cookie names are accepted, with a strict set of characters.
- **Someone else's session planted in the app.** The result must be encrypted to a key that only the app, the browser tab and the gateway have seen.
- **Logs, history, referrers, crash reports.** Addresses only ever contain public keys and encrypted data. The page sends no referrer, isn't cached and loads nothing from elsewhere. Neither side logs the session, and errors don't quote it.
- **Expiry.** The cookies end with the sessions they carry. The page notices when its live connection is refused and offers to sign in again, which leads to the app's sign-in screen.

There is no separate `state` or PKCE challenge. `state` ties an answer to the request that caused it, and a challenge stops someone who intercepts the answer. The one-time key does both: only the app that asked can open the answer.

## What stays possible

- If Threebot isn't installed, another app could be installed under the name `dev.threebot.mobile`, start this flow with its own key and get the session if the person continues. Android doesn't allow two apps with one name, so this needs a phone without Threebot and a person who approves a sign-in they didn't start.
- A hostile default browser, or a phone under someone else's control, sees the session without this flow too.
- Linked machines share one session secret. Revoking an app session on one gateway doesn't revoke it on another, although each app only ever sends it to its own gateway.

## iPhone and older gateways

The request names the app (`app=android`), and the gateway has a short list of apps and how to return to each. The iPhone app can be added there and use `ASWebAuthenticationSession`. It isn't on the list yet: iOS lets any app ask for a `threebot://` answer, so the fixed package name has no equivalent and that step needs its own review.

A gateway from before this answers `/auth/app` with the ordinary web app, in the browser. Nothing is handed over. When the person returns, the app says the gateway may need an update. **Sign in here instead** opens Cloudflare's page inside the app as before, which still works with a one-time PIN or GitHub.
