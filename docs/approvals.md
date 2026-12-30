# Approvals

When a Bot's agent wants to do something its provider won't allow by itself, T3 Code shows an approval card and the Bot waits. This page says what the choices on that card do, which requests **Always** can cover, and which ones always ask.

Approvals only appear with **Settings → Permissions → Approvals** set to **Auto-review**. With **Full access** Bots run everything without asking, and none of the rules below do anything.

## Which requests a rule covers

Choose **Rules → Always** on a card to approve that request, and the same one from then on. "The same" means all of this is equal, character for character:

- the command, including spaces, quotes and capitals
- the folder it runs in
- the reason Codex gives, or that it gives none
- the Bot: a rule never applies to another Bot, or to a new Bot that takes a deleted one's name

Rules work for one kind of request: **a one-line shell command from Codex, on the computer Threebot runs on, whose card shows the folder**. It is the only card that shows everything that decides what will happen.

A rule for `npm test` doesn't cover `npm test -- -u`, and there are no wildcards. It does cover what the command runs: if the scripts behind `npm test` change, the rule still answers.

## Which requests always ask

Everything else, whatever rules you have:

- **Claude.** Its cards don't name the tool or the folder, so a command in one place looks like the same command in another.
- **OpenCode.** Its cards leave out `cd`, `export` and variable assignments.
- **Antigravity, Cursor, Pi, Copilot, Muse, Grok and any other provider.**
- **MCP tools and connected apps**, file changes, file reads, permission requests, network requests and links.
- **Codex commands** with more than one line, over 1,000 characters, without a folder, holding a password or token, or run by a subagent. Input Codex sends to a command that is already running asks too.
- **Bots on a linked machine.**
- **Questions, secrets and sign-ins.** A rule never answers those.

On these cards **Always** is greyed out. Threebot also asks whenever it can't be sure: if it can't read your settings or its rules, if T3 Code doesn't answer, or if the card changed in the meantime.

## Always Ask wins

A line in **Settings → Permissions → Always Ask** beats every rule:

- A line that contains the command, or is contained in it, stops the rule. Capitals, spaces and punctuation don't matter, so `npm publish` also stops `npm publish --tag next`.
- **Adding or changing a line pauses every rule you saved before it.** A line can be a sentence, like "anything that goes to production", and Threebot can't tell which commands you mean. Paused rules are marked in Settings. Choose **Always** on the card the next time it asks to use the rule again.

**Rules → Never** on a card adds that command to Always Ask. It doesn't deny anything for you.

## Rules you type in Settings

Lines you type under **Allow without Asking** are instructions your Bots read. They never answer a card, and neither do rules saved from cards before this version.

## See and delete rules

**Settings → Permissions → Always allowed from cards** lists each rule with its Bot, command and folder. Delete one there and the next request asks again, even one Threebot is checking at that moment. Deleting a Bot deletes its rules.

Rules are kept in Threebot's signed policy file (`bot-policies.json`), not in a Bot's folder. If that file was edited by hand, Threebot ignores it and asks. Bots aren't sandboxed, though: see [Bot Isolation & Sandboxing](SANDBOX.md).

Each automatic approval is written to the audit log as `approval.auto`, with the command and the folder. One approval answers one request, and is never sent again for it.
