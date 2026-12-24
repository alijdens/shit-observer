# Welcome to S.H.I.T.

This is a sample review, for trying S.H.I.T. out. Your agent shared it with you and answers your comments as a guide: ask it anything, ask it to change this doc, nothing here is real work.

![You in your browser, the shit daemon on this computer and your agent: comments go from you to the agent, replies and edits come back](how-it-works.svg)

## Comment on a passage

Select a few words of this sentence, then press **Comment**, write a question and send it. On a phone, press a word until it's selected and drag the handles to take more.

Your comment opens a thread on that passage, marked in the doc.

## Watch the reply

The agent's reply arrives in the thread as it's written, without reloading. The header says whether the agent is busy or waiting for you.

Try asking it for a change: "make this section one sentence", say.

## See what changed

When the agent edits the doc, the version in the header moves on (`v1` to `v2`) and says what's new. Press it and pick **Changes since your last comment**: what the agent removed shows struck, and what it added marked. The same menu lists the older versions.

## Resolve a thread

Once a thread is settled, press **Resolve**. It leaves the doc and stays in the **Threads** list, under the resolved ones, where you can reopen it.

## Read the source

Switch the view from **Rendered** to **Source**, in the header or under ⋯ on a phone, to read the markdown as the agent wrote it, line by line. Comments work there too.

## Follow the links

A link does what you'd expect:

- [A web page](https://shit.observer) opens in a new tab.
- [A section](#see-what-changed) scrolls there.
- [Another doc](links.md) {{.Links}}
- The picture at the top is drawn from `how-it-works.svg`, the file next to this doc.{{with .Image}} {{.}}{{end}}
- [Private notes](.private/notes.md) {{.Notes}}

## Which files open

Links to files open in this review, read-only. The shit daemon decides which open at once and which wait for your approval, by these settings, {{.Source}}:

{{range .Settings}}- {{.}}
{{end}}
In this tour:

| File | With your settings |
|---|---|
{{range .Files}}| `{{.Name}}` | {{.What}} |
{{end}}
A file that asks waits for you where the agent runs: on a page on this computer that the review links to, or in your conversation with the agent, which asks you too. Nothing sent through a review approves a file or changes these settings, neither the review page nor a comment, so a lost phone can't open the rest of your computer.

To change them, run `shit config set` in a terminal, or ask your agent in your conversation with it; `shit help config` explains each setting. Ask your agent here for what each choice would open.
