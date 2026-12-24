package webserver

import (
	"fmt"
	"net/http"
)

// serveMissingLine answers a path under line, a line the server doesn't serve, with a page of its own in
// place of the app, saying which side to update: an older line than latest is that of a shit too old for
// the relay, a newer one that of a shit the relay hasn't caught up with. It runs no script and needs no file
// besides itself, under the policy every page gets.
func serveMissingLine(w http.ResponseWriter, line, latest uint32) {
	title, text := "Update shit",
		"This link is for an older version of <code>shit</code> than this relay serves. Run <code>shit update</code> "+
			"on the computer <code>shit</code> runs on, or ask your agent to, then open the link again."
	if line > latest {
		title, text = "The relay hasn't been updated yet",
			"This link is for a newer version of <code>shit</code> than this relay serves. Open it again once the relay is updated."
	}
	h := w.Header()
	h.Set("Content-Type", "text/html; charset=utf-8")
	// The relay may serve the line after its next deploy.
	h.Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusNotFound)
	fmt.Fprintf(w, `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>%[1]s · S.H.I.T.</title>
</head>
<body>
<main>
<h1>%[1]s</h1>
<p>%[2]s</p>
</main>
</body>
</html>
`, title, text)
}
