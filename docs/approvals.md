# Approvals

When a Bot's agent wants to do something its provider won't allow by itself, T3 Code shows an approval card and the Bot waits. This page says what the choices on that card do, which requests **Always** can cover, and which ones always ask.

Approvals only appear with **Settings → Permissions → Approvals** set to **Auto-review**. With **Full access** Bots run everything without asking, and none of the rules below do anything.

## Which requests a rule covers

Choose **Rules → Always** on a card to approve that request, and the same one from then on. "The same" means all of this is equal, character for character:

- the command, including spaces, quotes and capitals
- the folder it runs in
- the reason Codex gives, or that it gives none
- the Bot, in the T3 Code project where you saved it: a rule never applies to another Bot, or to a new Bot that takes a deleted one's name. For a Bot made from one of your own projects, it works only in that Bot's chat.

Rules work for one kind of request: **a one-line shell command from Codex, on the computer Threebot runs on, whose card shows the folder**. No other card says both what will run and where.

**A rule covers any access Codex asks for with that command**, including running it outside Codex's sandbox, with wider permissions, in an interactive terminal, or in another environment if you connected Codex to several. T3 Code doesn't put that on the card, so Threebot can't tell those requests apart. Choose **Always** only for a command you'd let run with full access.

A rule for `npm test` doesn't cover `npm test -- -u`, and there are no wildcards. It does cover what the command runs: if the scripts behind `npm test` change, the rule still answers.

## Which requests always ask

Everything else, whatever rules you have:

- **Claude.** Its cards don't name the tool or the folder, so a command in one place looks like the same command in another.
- **OpenCode.** Its cards leave out `cd`, `export` and variable assignments.
- **Antigravity, Cursor, Pi, Copilot, Muse, Grok and any other provider.**
- **MCP tools and connected apps**, file changes, file reads, permission requests, network requests and links.
- **Codex commands** with more than one line, over 1,000 characters, without a folder, with invisible characters, holding a password or token, or run by a subagent. Input Codex sends to a command that is already running asks too.
- **Bots on a linked machine**, and chats that two Bots claim as theirs.
- **Questions, secrets and sign-ins.** A rule never answers those.

On most of these cards **Always** is greyed out. On the rest it saves nothing and says so. Threebot also asks whenever it can't be sure: if it can't read your settings or its rules, if T3 Code doesn't answer, or if the card changed in the meantime.

## Always Ask wins

A line in **Settings → Permissions → Always Ask** beats every rule:

- A line that contains the command, or is contained in it, stops the rule, and **Always** saves nothing for that command while the line is there. Capitals, spaces and punctuation don't matter, so `npm publish` also stops `npm publish --tag next`. A longer sentence stops only rules saved before you added it, unless it has the whole command in it.
- **Any change to Always Ask pauses every rule you saved before it**, also when you remove a line. A line can be a sentence, like "anything that goes to production", and Threebot can't tell which commands you mean. Paused rules are marked in Settings, and undoing the change doesn't bring them back. (If the list is edited in its file and put back before Threebot looks at it, Threebot sees no change.) To use one again, choose **Always** the next time its card asks.

**Rules → Never** on a card adds that command to Always Ask. It doesn't deny anything for you.

## Rules you type in Settings

Lines you type under **Allow without Asking** are instructions your Bots read. They never answer a card, and neither do rules saved from cards before this version.

## See and delete rules

If Threebot has no password or other sign-in, any program on this computer can answer cards and save rules as you. Set one before you rely on rules.

**Settings → Permissions → Always allowed from cards** lists each rule with its Bot, command and folder. Delete one there and the next request asks again, even one Threebot is checking at that moment. Deleting a Bot deletes its rules.

Rules are kept in Threebot's signed policy file (`bot-policies.json`), not in a Bot's folder. If that file was edited by hand, Threebot ignores it and asks, until it next saves its own copy. So delete rules in Settings, not in the file. Bots aren't sandboxed, though: see [Bot Isolation & Sandboxing](SANDBOX.md).

Each automatic approval is written to the audit log as `approval.auto`, with the command and the folder. One approval answers one request: nothing is remembered or approved for a while.
