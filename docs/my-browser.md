# My Browser: let Bots use your own browser

My Browser lets a Bot you choose work in your own Chrome or Brave, with the sign-ins you already have, while you watch. It is a Labs feature: it is off until you turn it on, and it needs the Threebot extension.

## My Browser or Computer › Browser?

| | **Computer › Browser** | **My Browser** |
|---|---|---|
| Where the browser runs | On the computer that runs Threebot, operated by T3 Code | On your own computer, in the browser you use every day |
| Sign-ins | The ones saved in that browser | Yours, in your browser |
| Who can use it | Your Bots, as T3 Code allows | Only the Bots you allow, one by one, per browser |
| Setup | Nothing extra | Extension and pairing |

Use My Browser when the job needs your own session, such as a site behind a second factor or a passkey that only your computer has.

## What you need

- Threebot with **Settings → Labs → My Browser** turned on.
- Chrome, Brave or another Chromium browser, version 126 or later.
- A way for that browser to reach Threebot: an `https://` address, or `http://127.0.0.1` / `http://localhost` when Threebot runs on the same computer. Plain `http` to any other machine is refused.
- A T3 Code version that can give a Bot its own MCP server. A Bot's details say so when it can't.

## Install the extension

1. Download `threebot-browser-extension.zip` from the release that matches your Threebot: on stable, the [latest release](https://github.com/swk-tools/threebot/releases/latest/download/threebot-browser-extension.zip); on the nightly channel, your matching nightly prerelease on the [Releases page](https://github.com/swk-tools/threebot/releases). Each release also lists it in `SHA256SUMS`.
2. Unzip it into a folder you will keep, such as `~/threebot-browser-extension`.
3. Open `chrome://extensions` (`brave://extensions` in Brave) and turn on **Developer mode**.
4. Select **Load unpacked** and choose that folder.
5. Pin **Threebot: My Browser** to the toolbar. Selecting it opens the side panel.

The extension speaks the browser's language: English, Spanish, German, French, Japanese, Korean, Brazilian Portuguese and Simplified Chinese.

## Pair it

1. In Threebot, open **Settings → Machines → My Browser** and copy the address shown there.
2. In the side panel, enter it and select **Connect with Threebot**. Chrome asks whether the extension may use that address.
3. A Threebot tab opens. Check that it shows the same code as the panel, then select **Allow**. If the panel doesn't notice, which happens with an address that is neither on this computer nor on Tailscale, copy the token from that tab and paste it under **No automatic connection? Paste the token**.
4. In each Bot you want to use it, open the Bot's details and, under **Computer**, turn the browser on. The tools reach the Bot in its next session.

One paired browser is one profile on one computer. **Unpair** in the panel ends it. So does **Revoke** under **Settings → Remote access → Paired browsers** for the chat in the panel, and **Remove** under **My Browser** for the tabs. Changing your Threebot password revokes every paired browser.

To let Bots use the browser without showing Threebot in the panel, choose **Manual setup with code (advanced)** instead. **Pair a browser** in Threebot shows the code: it works once, for ten minutes.

## Chat in the side panel

Once connected, **Open Threebot chat** shows Threebot inside the panel, next to the page you are on. It has your Bots and their chats. The Vault, a Bot's files and memory, settings changes and routines stay in a normal Threebot tab.

When the open Bot already has a group in this browser, **Let _Bot_ control this tab** above the message box shares the tab in view along with your next message. The chip in the message box names the site. Remove it before you send and nothing is shared.

## Allow a Bot

The first time a Bot wants to open a page, the extension asks: **Let _Bot_ use this browser?** It asks once per Bot and remembers the answer until you remove the Bot under **Bots allowed here** (which also stops what it has open). If you say no, that Bot isn't asked about again for ten minutes.

Both permissions are needed: the switch in Threebot and your yes in the browser.

## What you will see

- Each Bot works in **its own window and tab group**, named after it. Blue means the Bot has control, yellow means you do.
- The browser shows its "Threebot: My Browser started debugging this browser" bar while a Bot is at work. That is how the extension reads and clicks pages. Selecting **Cancel** on it ends that group.
- The toolbar icon shows the number of groups, or `!` when there is a question for you.
- The side panel lists each group, its tabs and who has control.

**Keep the Bot's window in view.** A Bot can only click, type and take pictures in a tab that is visible. On macOS and Windows, Chrome can treat a window that is completely covered by others as hidden, so leave at least part of it showing. A minimized window never works. The Bot is told `tab_hidden`, and the panel offers **Show window**.

## Questions before risky steps

Before paying, deleting, publishing, sending, sharing or submitting something, pressing a button without a name, using a keyboard shortcut outside a text field, or confirming a page's dialog, the extension asks you. You can only allow it **once**. No answer within 45 seconds means no.

The question shows in the side panel, or in a small window when the panel is closed. **Don't allow** has the focus, **Allow** waits a moment before it can be selected, and `Escape` or closing the window means no.

This is a floor, not a guarantee. It reads the names and forms on the page, in the languages above, so a button called "Continue" that isn't part of a form could pay without asking. So could plain text that a page made clickable, unless one of those words, such as "Pay now" or "Delete account", is all it says. Don't leave a Bot unattended somewhere a single click costs you money.

## Take over, hand back and stop

- **Take over** before you touch a Bot's tabs: the extension doesn't notice you typing or clicking in them by itself. This covers every group that Bot has in this browser: it can't act in any of them or open another until you **Hand back**, and then it has to look at the page again.
- **Stop** ends a group at once, also with no connection. Your browser keeps the tabs open. For ten minutes that Bot can't open another, even if the browser or Threebot restarts. To let it back sooner, remove it under **Bots allowed here**: the extension asks you again the next time it comes.
- **Stop all Bots** does the same for every group, and also holds off the allowed Bots that had nothing open. So does `Alt+Shift+X`, if the browser gave the extension that shortcut: check `chrome://extensions/shortcuts`.

## Add a tab to a group

With a tab in view, select **Add this tab to _Bot_'s group**. The panel names the site first: the Bot can then read and use it with your sign-in. Dragging a tab into the group does the same, and dragging it out takes it back. Tabs you add are never closed by the Bot. A group can have up to 20 tabs in use.

## Block sites

**Settings → Machines → My Browser → Blocked sites** lists sites, with their subdomains, that no Bot can open or read in your browser. Threebot's own address is always blocked, also when another page embeds it.

## What leaves your browser, and what doesn't

- The text of the pages a Bot reads, their addresses and titles, and the pictures it takes go to **your Threebot** and, from there, to **the AI provider that Bot uses**.
- Values of password, card and one-time-code fields are removed from page text and painted over in pictures, and a Bot can't type into them. Picture redaction is applied after capture from the page's live DOM geometry (discarding and retrying if a frame navigates mid-capture). A secret that a page shows as ordinary text is read like any other text.
- Threebot keeps an audit line for each action. The extension sends nothing anywhere else.

The permissions it asks for:

| Permission | Why |
|---|---|
| `debugger` | Read, click, type and take pictures in the tabs of a Bot's group |
| `tabs`, `tabGroups` | Keep each Bot in its own group and know which tabs are in it |
| `sidePanel` | The panel |
| `storage` | The pairing, the Bots you allowed and the open groups |
| `alarms` | Reconnect after the browser puts the extension to sleep |
| `declarativeNetRequestWithHostAccess` | Sign the panel in: it adds this browser's own key to the panel's requests to your Threebot, and to nothing else |
| Access to `localhost`, and to your Threebot's address once you agree | Show Threebot in the panel |

It asks for no access to any other site's data as such, no cookies and no history. It only reads and drives the tabs in a Bot's group, but the `debugger` permission is powerful: install it only from your Threebot's releases.

## Behind Cloudflare Access

[Cloudflare Access](cloudflare-access.md) asks for a Google sign-in on every request, and the extension can't complete it. To pair through such an address, add a second Access application for the path `bot.example.com/api/browser-bridge/ws` with a **Bypass** policy. Only that path: it has its own authentication (the single-use pairing code, then the browser's token), accepts connections only from browser extensions and answers nothing while Labs is off. Without the bypass, the panel says it couldn't reach Threebot.

## Update

Download the new zip, unzip it **into the same folder** and select the reload button on the extension's card. A different folder gives the extension a new identity, and you have to pair again. When your Threebot and the extension no longer match, the panel says so.

## Limits

- One window or profile at a time per pairing. A second one takes over and the first says so, with **Use it here**.
- A page that another extension has added its own content to can't be used by a Bot. Do that step yourself or turn the other extension off for the site.
- Pop-up windows a page opens aren't part of the group.
- Browser pages (`chrome://`), other extensions and local files can't be opened.
- Direct file download addresses aren't prompted before the browser saves the file.
- On macOS, choosing from a native drop-down list may not work with every list.

## Troubleshooting

| What you see | What to do |
|---|---|
| "Couldn't reach Threebot at that address" | Check the address, that My Browser is on in Labs, and the Cloudflare Access note above |
| "That code is wrong or no longer works" | Get a new code. Each works once, for ten minutes |
| The Bot says `tab_hidden` | Select **Show window** and keep part of it in view |
| "Another extension added its own content" | Turn that extension off for the site |
| "This extension and your Threebot don't match" | Install the zip from your Threebot's release |
| "Another window or profile is connected" | Select **Use it here** in the one you want |
| The Bot has no `browser_*` tools | Check the switch in the Bot's details and start its next session |
