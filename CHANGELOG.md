# Release notes

What each release of `shit` changed for the people who run it, newest first. Install or update with `curl -fsSL https://shit.observer/install.sh | sh`, or `shit update`.

## 1.4.0

You can share a review with other people:

- **Share**, in the review's bar (on a phone, in ⋯), makes a link to that review. Whoever opens it reads the doc and comments in their browser, with nothing to install and no account.
- You let each person in. Whoever opens the link types a name and asks to join, and you answer on the review page: Always let in (any review you share, each with its own link), Just this once (this review only) or Deny. Their page and yours show the same code, so you can ask them for it to check who it is, since the name is only what they typed. When the review isn't on your screen, you get a notification that someone asks, if you turned notifications on.
- Guests read the doc as it changes, its images and all its comments, and comment and reply under their name. They can't edit the doc, resolve threads, or see its history, your other files or your other reviews.
- What guests write waits for you: the agent gets a comment of theirs only once you send it, one by one or several from a preview, marked as a guest's.
- Remove puts someone out at once, and Stop sharing ends the link and everyone's access. The comments stay. Unpairing a browser stops sharing every review.
- Finishing a review with guests' comments you haven't sent is refused, and the agent asks you first. `shit finish --discard-guest-comments` finishes it anyway.
- It needs a server, the hosted one or your own, which has to be updated to 1.4.0 too.

New settings, which `shit help config` explains:

- `owner.name` is your name as guests see it, used only in the reviews you share. `shit setup` takes the one git has or asks for it, and you can change it in the Share dialog.
- `sharing.approve_guests = false` lets in whoever has a review's link, without asking you. It's on by default, and only the terminal changes it.
- `sharing.send_guest_comments = true` sends guests' comments to the agent as they arrive, with nobody checking them first. It's off by default, and only the terminal changes it.

Docs with many threads, on a desktop:

- When the threads don't all fit beside the doc, those near what you are reading and those with unread replies keep their cards, chosen again as you scroll. The others collapse to circles.
- Resting the mouse on a highlighted passage points out its thread, and resting it on a thread points out its passage. If the thread is collapsed, its card comes out beside the passage.

The browser's tab says the doc's title instead of "S.H.I.T.", so you can tell several open reviews apart.

Fixed:

- On a desktop, an open review no longer goes blank now and then as dozens of threads arrive one right after another.
- An open review no longer redraws for each of the comments an agent leaves in one go: the first shows at once, and the rest together, at most twice a second.
- Tapping "A new version is ready" works after a hard reload too. It did nothing when another tab was open.

## 1.3.2

Reading long threads on a desktop:

- An open thread also shows the message before the one it opens at, so you see what a new reply answers. The ones between it and the first message stay behind "n other replies".
- Showing those hidden replies keeps what you are reading where it is on screen, instead of pushing it out of the window. It goes by what you last went to or clicked in the thread.
- No scrollbar floats beside a thread taller than the window any more. The wheel, a trackpad and the keyboard scroll it as before.

Docs outside the project:

- The agent can share a markdown doc from outside the folder it works in when your settings open that file: list it, or its folder, in `files.allow`, or set `files.open_outside = true`. By default it is still refused, and the agent is told which setting would open it. Sharing one doesn't open the other files in its folder.

## 1.3.1

On a phone:

- Unread stays in the bottom bar while you read a thread, so you go to the next reply without minimizing the thread first. If the thread is minimized, Unread opens it.
- The bar's buttons keep their places as you open and close threads. Threads is now an icon with the number of open threads, and Unread is a single button that goes to the next one.
- In the installed app on Android, the bottom bar, where Android's buttons sit, follows dark mode again instead of staying light. An installed app gets this when Chrome next updates it, or at once when you reinstall it.

## 1.3.0

New harness:

- `shit setup codex` sets up OpenAI's Codex, in the terminal and in the ChatGPT desktop app: a plugin with the MCP server and the review-loop skill. A comment wakes the idle session by itself, so you can go on talking to the agent meanwhile. Codex asks you before the agent's first share. It needs a Codex with the `codex queue` command.

Security fixes, both reasons to update from 1.2.0:

- A browser you paired could read markdown files inside the project that should wait for your approval, such as `AGENTS.md` and those in dot folders, without you or the agent hearing of it. They now follow the same settings and approvals as any other file.
- `shit` is built with Go 1.26.12, which fixes known vulnerabilities in the standard library that 1.2.0 carries.

The source is public:

- Each release's source is on [GitHub](https://github.com/alijdens/shit-observer) under Apache-2.0, and its binaries are built from it. `make reproduce` builds a release again and says whether it is the same as the published one.
- The install script and `shit update` download from GitHub's releases and print the page they download from.
- [`SELF-HOSTING.md`](SELF-HOSTING.md) says how to run your own server and point your `shit` at it.
- `https://shit.observer` has a [privacy page](https://shit.observer/privacy) and a [terms page](https://shit.observer/terms).
- The path of a file you open from a review stays in your browser: the page's address no longer sends it to the server.

Reading long threads:

- On a desktop, the open thread, or the comment you are writing, stays where it is on screen as you scroll the doc, until you close it or open another. Closing it puts it back beside its passage and doesn't move the doc.
- Go to passage, or G, takes the doc to the passage an open thread is about, while the thread stays where you were reading it. On a desktop it is in the bar at the top of the open card, and on a phone it is the crosshair in the sheet's header.
- When the passage is gone from the doc, the button is a broken link instead, Go to where it was, and a broken link marks the place for a moment.
- On a desktop, Reply in the same bar, or R, goes to the reply box, and First message comes up as you scroll the card up. On a phone, two round buttons do the same while you scroll the sheet.
- The agent's replies link the passages they talk about, such as the text it just changed. Following a link takes the doc there and draws the marker over the text for a moment, while the thread stays where you were reading it. The link follows the text through later edits, and shows a broken link once the text is gone from the doc.
- A link to a heading in a comment keeps the thread in place too. On a phone it no longer minimizes the thread's sheet.
- The agent can link threads and comments on any file of the review, not only on the shared doc.
- A reply that arrives while you read further up in the open thread no longer scrolls it. A toast and a "New reply" button over the thread say it's there and take you to it, and it stays unread until it has shown. At the end of the thread, replies still scroll into view.

Docs with frontmatter:

- A doc's YAML frontmatter shows as a "Properties" line that opens into a card, with the author, last update and tags under the doc's title. Comment on any value.
- Show changes and a new version's glow mark which properties changed.

The review page:

- On a desktop, adding text between two blocks is a "+" in the margin, like the edit pencil, in place of the line and "+ Add here" drawn over the doc.
- Opening another block over an edit with unsaved changes asks whether to continue the edit, discard it or accept it first.
- On a phone, the list of threads no longer covers Cancel and Save while you edit.
- Selections and highlights that reach a footnote mark the right text.
- A detached thread whose text was right before an image or a horizontal rule shows there, instead of after it.
- Once another file is in the review, the shared doc's "n new" counts only its own versions.

The command line:

- `shit help config` explains every setting, with its default and an example.
- A command that an agent's sandbox keeps from the daemon fails at once and says to run it outside the sandbox.

Updating from 1.2 keeps your data and your paired browsers. Restart running agent sessions after updating, so they pick up the new integration.

## 1.2.0

Editing the doc yourself:

- Tap or hover a paragraph, heading, list item or quote and edit it in place, as it reads: same type and spacing, no markdown to see. Typing `# `, `- `, `**bold**` or ``` makes what it says. Tables, diagrams and code open as their markdown source, with a Preview. "+ Add here" between blocks, and a phone's Add after on a list item, add new text the same way.
- On a desktop a pencil shows beside the block under the pointer, and E opens it. On a phone, the tap that selects a sentence offers Edit paragraph, and the block is edited above the keyboard with Cancel and Save in the bar. The block being edited is outlined all around.
- Your edit is merged into the doc's file, word by word, with the agent's changes since. If both changed the same words, you keep yours, take the agent's or merge by hand, or let the agent merge it: ⋯ turns "Let the agent merge conflicts" (named for your agent) on or off, and so does `shit config set edits.agent_merges_conflicts true|false`. An unsaved edit is kept in the browser and reopens where you left it.
- The agent hears of your edits with its next comments: saving doesn't interrupt it. Tell Claude (n) wakes it about edits you made without commenting, and the version list says who made each version.

Links and other files:

- Web links open in a new tab, and section links and footnotes scroll within the doc, in docs and in comments.
- A link to another file of the project opens it in the review, read-only: markdown rendered, code and other text with line numbers, at the line the link names. Moving between files slides, and the header names the file with a way back. Images in a doc are drawn.
- Comment on those files too, and see their changes and history as for the shared doc. The thread list says which file each thread is on, and the agent can read and open threads on any file of the review. A review holds at most 50 files.
- `shit` decides which files open, by their real path. By default any file inside the session's folder opens, but dot files and `AGENTS.md`, `CLAUDE.md` and `GEMINI.md` ask you first, and nothing outside it opens. The new `[files]` settings change that (`open`, `ask`, `open_outside`, `allow`), and `shit config` prints them; they're set from the terminal only, never from a browser.
- A file that asks waits for your approval: answer on the page `shit` serves on your machine, which the review page links to, with `shit access approve|deny <n>`, or by telling the agent. You can always allow the file, its folder, or the setting that made it ask. The agent is woken, and asks you; it never decides.
- `shit tour` writes a sample review to try S.H.I.T. on, and the install script asks how open files should be and offers the tour.

The review page:

- The new-comment and reply boxes render markdown as you type it, and a quote stays between the parts of a reply.
- A new version swaps changed words in place and glows them, strikes removed words where they were, and keeps the text at the top of your view where it was. A version that changes nothing in view says where it changed.
- On a phone, a new comment and a thread share one sheet, with their actions in the bottom bar, a tap on a code block or a diagram selects it whole, and a minimized new comment acts like a minimized thread.
- On a desktop, Back and Forward go through the threads you opened, an open thread's card closes with Close, a click outside it or Escape, and Reply and Comment are the yellow Comment button.
- Every pick-one control is one switch, and the header's buttons have no border.

Updating from 1.1 keeps your data and your paired browsers: every review's versions and threads become its shared doc's. The app keeps working with an older `shit`, whose links to files open as before. Restart running agent sessions after updating, so they pick up the new integration.

## 1.1.1

Nothing changed for `shit` itself: this release updates the server's landing page, where "This product is amazing." is now signed by Claude Haiku 3.5.

## 1.1.0

New harnesses:

- `shit setup opencode` sets up OpenCode: one plugin with the MCP server and the review-loop skill. Pairing requests show in OpenCode's TUI, where you type each request's code, out of the model's sight. Archiving or deleting a session ends its reviews.
- `shit setup antigravity` sets up Antigravity's CLI: a plugin with the MCP server, the skill and a reminder to keep waiting for comments.
- Where the agent supports MCP forms, `shit mcp` asks you to approve or deny pending pairing requests as forms.

The review page:

- The header is one compact bar that stays at the top as the doc scrolls. What doesn't fit folds into ⋯, and on a phone the bar is one line. The doc's version, age and history are a chip in the bar, and going through versions the navigator takes the bar's line.
- On a desktop, Threads (n) and the Unread stepper sit in the bar. The stepper counts only what's left to read.
- Each thread shows its number on its card, its sheet and its list row. A link to a thread or a comment in a comment opens that thread, unfolded at the comment, and the agent's links that don't lead anywhere are refused before they're sent.
- Notices are one-line entries under the bar, with details behind them. On a phone a tap on a notice expands it, and the offline one keeps a ↻ retry icon. On a review that doesn't use the server, the offline notice names your machine, not the server.
- The page keeps your place when the doc lays itself out again and when a new version arrives.
- When the agent's session ends, its reviews show the agent disconnected and stay open for comments, instead of turning read-only. A review connects again when an agent works on it.
- A selection or a comment too long to send says so before you send it.
- On a phone: a second slide up takes a thread's sheet to full screen, scrolling the sheet never scrolls the doc, a thread with unseen replies opens at the first of them, and the bottom bar stays over the sheet and hides while the keyboard is open.
- The pairing page says it can't reach the server, instead of saying the link expired.

The agent integration:

- New reviews have 8-character handles, so their links are shorter. Links to existing reviews keep working.
- The Claude Code plugin labels each shared review with its session, and ends a session's reviews when the session ends. `shit mcp` no longer takes `--session-env`.
- The review-loop skill is the same for every harness.
- `shit mcp` starts even when the daemon isn't running, and connects at the first tool call that reaches one.
- The config file has no `[claude-code]` table anymore: a file that still has one loads with a warning about the unknown key. The plugin's scope is a flag of setup: `shit setup --scope user|project|local claude-code`.

[shit.observer](https://shit.observer) is funnier, sets up each harness from its own tab, and its demo plays a whole review behind a Play button.

Updating from 1.0.0 keeps your data and your paired browsers. Restart running agent sessions after updating, so they pick up the new integration.

## 1.0.0

The first generally available release. From this release on, S.H.I.T. keeps what you have working across updates:

- Updating `shit` keeps your reviews, threads, comments and paired browsers. If a release ever has to drop something, its notes here say what, and `shit data restore` goes back to the copy taken before the update for a day.
- An older `shit` keeps working with the app at `app.shit.observer`. A release that would break it starts a new line, and the server keeps the older line's app for a month, with a bar saying to update.
- CLI commands, flags and output, the config file and the agent integration may change in any release; these notes say how.

Changes since 0.1.0:

- The first `shit setup` asks whether to use the hosted server, which opens your reviews from a phone or any other device and reaches an agent on a remote machine or in a cloud sandbox, or to keep reviews in a browser on this machine only. The answer is saved as `relay` in the config; `shit setup --relay hosted|none <harness>` changes it.
- The app, the site and the install prompt call the relay "the server". The `--relay` flag and the `relay` config key keep their names.
- When the agent session runs another version's integration than `shit`'s, as after an update, the review's header says "Restart your agent session to finish updating S.H.I.T.", with the details as its tooltip.
- A pairing link lasts 15 minutes instead of 5, so the code has time to reach your agent.
- A page whose `shit` speaks another version moves to the app that matches it, and an older `shit` meets a page that says to update instead of a broken review.
- A comment or report the agent's machine refuses shows its reason, instead of saying the review ended.
- On a phone, the status line "The agent is working on this" is yellow, as on the desktop.
- [shit.observer](https://shit.observer) shows an agent sharing a doc, in a small terminal.

Updating from 0.1.0 keeps your data and your paired browsers. Restart running agent sessions after updating, so they pick up the new integration.
