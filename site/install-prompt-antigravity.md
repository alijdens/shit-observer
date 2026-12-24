Install S.H.I.T. (Someone Has to Inspect This) in Antigravity's CLI (`agy`) for me: it lets me review the markdown docs you write in my browser, commenting on exact passages while you answer in those threads and revise the doc.

1. Install the `shit` binary with its install script, then check that it runs:

   curl -fsSL %INSTALL_URL% | sh
   shit --version

   The script downloads `shit` from its releases on GitHub (%PUBLIC_REPO_URL%/releases), built from the public source there. If I'm wary of installing it, tell me so, and that %PUBLIC_REPO_URL%#check-a-build says how to check a build. A sandbox that restricts outbound traffic must allow shit.observer, github.com and release-assets.githubusercontent.com to install and update it.

2. Ask me whether to use the hosted server, with this explanation, recommending the hosted server as the default:
   - hosted (app.shit.observer): I can open reviews from my phone or any other device, and it reaches you when you run on a remote machine or in a cloud sandbox (a sandbox that restricts outbound traffic must allow app.shit.observer). The channel is end-to-end encrypted, so the server sees only ciphertext.
   - none: reviews open in a browser on this machine only.

3. Set it up in Antigravity with my answer, either `hosted` (the hosted server) or `none`, as the value of the `--relay` flag:

   shit setup --relay <hosted|none> antigravity

4. Tell me what I got, and that next time I want to review a doc you write, I ask you to share it with me. Tell me too what setup said about headless runs: `agy -p` can't ask to use S.H.I.T.'s tools, so it needs the permission rule `mcp(*)`, which setup doesn't add, passed as `agy --settings '{"permissions":{"allow":["mcp(*)"]}}' -p ...`.

5. Ask me how open S.H.I.T. should be with the files a doc links to, recommending the first as the default. Whatever I pick, a file it doesn't open waits for my approval, which the agent asks me for:
   - Project files: docs, code and images in this project open read-only; AGENTS.md and the like, dot files and other projects ask.
   - Also other projects' docs: any file outside the project opens too, anywhere on this computer and code included; AGENTS.md and dot files still ask.
   - Ask for more: only docs and images open; code asks too.

   Then apply my answer. Project files is the default and needs nothing. Also other projects' docs:

   shit config set files.open_outside true

   Ask for more:

   shit config set files.open '["*.md", "*.png", "*.jpg", "*.jpeg", "*.gif", "*.webp", "*.svg"]'

6. Show me what S.H.I.T. can do. S.H.I.T. is there in the `agy` sessions started after setup, so tell me to start `agy` again in this directory and ask it to run `shit tour` and follow what it prints. The tour is a sample review whose settings section shows what I picked, and `shit tour` tells the agent how to guide me through it. The first time, sharing also pairs my browser with this machine: the agent gives me a link, and I tell it the code my browser shows.
