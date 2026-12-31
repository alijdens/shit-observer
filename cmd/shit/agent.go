package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"strconv"

	"github.com/alijdens/shit-observer/internal/api"
	"github.com/alijdens/shit-observer/internal/cmdline"
	"github.com/alijdens/shit-observer/internal/feedback"
)

// The agent's commands. Each takes the review's handle; none lists
// reviews.

var (
	reviewArg = argDecl{name: "review", description: "the review's handle, as sharing the doc printed it"}
	threadArg = argDecl{name: "thread", description: "the thread's number"}
)

const exampleReview = "K7Q2M4ZPJXRWNVTGHYBACHDLFE"

const waitDescription = `Returns once the review has comments you haven't read, edits the owner told you about, or files a
browser asked to open that wait for the owner's approval, at once if it has some, printing how many and
where the edits are, but none of the comments' text, and each file request with what to do about it.
Run it in the background: while it waits, the review shows the owner that you're listening. Read the
comments and edits with ` + "`shit threads <review>`" + `, ask the owner in the conversation about the
files, then wait again.`

// runWait never reads stdin: harnesses run it as a background command.
func runWait(ctx context.Context, stdout io.Writer, v values) error {
	review := v.arg("review")
	c, err := connect(ctx)
	if err != nil {
		return err
	}
	res, err := c.WaitForCommentsWithResponse(ctx, review, &api.WaitForCommentsParams{})
	if err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		return fmt.Errorf("waiting on review %s: %w; run `%s wait %s` again", review, err, cmdline.Self(), review)
	}
	switch {
	case res.JSON200 != nil:
		if _, err := io.WriteString(stdout, feedback.Waited(cmdline.Self(), review, *res.JSON200, false)); err != nil {
			return err
		}
		if w := res.JSON200.Warning; w != nil {
			if _, err := fmt.Fprintf(stdout, "Warning: %s\n", *w); err != nil {
				return err
			}
		}
		if n := res.JSON200.Notice; n != nil {
			_, err = fmt.Fprintf(stdout, "Notice: %s\n", *n)
		}
		return err
	case res.JSON503 != nil:
		return fmt.Errorf("the daemon stopped while waiting: run `%s wait %s` again", cmdline.Self(), review)
	}
	return refusal(res.JSON404, nil, res.Status(), res.Body)
}

func runThreads(ctx context.Context, stdout io.Writer, v values) error {
	review := v.arg("review")
	params := &api.ListThreadsParams{}
	if v.arg("thread") != "" {
		id, err := threadID(v)
		if err != nil {
			return err
		}
		params.Thread = &id
	}
	c, err := connect(ctx)
	if err != nil {
		return err
	}
	res, err := c.ListThreadsWithResponse(ctx, review, params)
	if err != nil {
		return err
	}
	if res.JSON200 == nil {
		return refusal(res.JSON404, nil, res.Status(), res.Body)
	}
	_, err = io.WriteString(stdout, feedback.Format(review, *res.JSON200)+feedback.AccessRequests(cmdline.Self(), review, res.JSON200.AccessRequests)+feedback.WaitReminder(cmdline.Self(), review, res.JSON200.Listening, false))
	return err
}

const commentDescription = `Opens a thread as the agent on a passage of the doc as it is now, to get the owner on it: a question,
a choice to make, something to test; not for every edit. The quote must occur exactly once in the doc,
or exactly once on --line; otherwise the command says on which lines it occurs. Prints the thread's
number and line.

With --file, the thread is on that file instead of the shared doc: a file of the review, as ` + "`shit threads`" + `
names it, or one the [files] settings open without asking, which then joins the review. A file that
asks is refused: the owner has to open it in the review first.

` + linksDescription

const replyDescription = `Posts text in the thread as the agent; the owner sees it at once.

` + linksDescription

// linksDescription teaches the links to a thread, a comment or a passage where the agent writes them.
const linksDescription = `Link another thread or a comment in the text, by the ids ` + "`shit threads`" + ` shows:
[thread 15](shit:thread/15) links thread 15, [your choice](shit:comment/412) links comment 412. They
show as links in the owner's review page; plain text such as "thread 15" doesn't.

Link a passage of the file the thread is on by quoting it as the link's title:
[retry budget](shit:passage "at most 3 attempts"). The quote is the file's markdown source as it is now,
within one line, and must occur exactly once. Put one that holds a " between ' instead, as in
(shit:passage 'the "hot" path'), or write each " in it as \". The command prints the passage's number,
which later comments can link as shit:passage/87, without the quote. When a reply says what you changed,
link the passages you changed. Open a thread on a passage only when you need the owner there, not to
point at it.

A link to a thread, a comment or a passage that isn't in the review is refused, saying which.`

func runComment(ctx context.Context, stdout io.Writer, v values) error {
	review := v.arg("review")
	req := api.OpenThreadRequest{Quote: v.arg("quote"), Text: v.arg("text")}
	if file := v.flagString("file"); file != "" {
		req.File = &file
	}
	if arg := v.flagString("line"); arg != "" {
		line, err := strconv.Atoi(arg)
		if err != nil || line < 1 {
			return v.usageError(fmt.Sprintf("--line %q: want a line's number, counted from 1", arg))
		}
		req.Line = &line
	}
	c, err := connect(ctx)
	if err != nil {
		return err
	}
	res, err := c.OpenThreadWithResponse(ctx, review, req)
	if err != nil {
		return err
	}
	if res.JSON201 == nil {
		if res.JSON422 != nil {
			return errors.New(res.JSON422.Message)
		}
		return refusal(res.JSON404, nil, res.Status(), res.Body)
	}
	out := fmt.Sprintf("Thread %d", res.JSON201.Id)
	if f := res.JSON201.File; f != nil {
		out += " in " + *f
	}
	if l := res.JSON201.Lines; l != nil {
		out += " " + feedback.Span(*l)
	}
	_, err = fmt.Fprint(stdout, out+"\n"+feedback.Passages(res.JSON201.Passages)+feedback.EditsNotice(cmdline.Self(), review, res.JSON201.UnreadEdits, false))
	return err
}

func runReply(ctx context.Context, stdout io.Writer, v values) error {
	review := v.arg("review")
	thread, err := threadID(v)
	if err != nil {
		return err
	}
	c, err := connect(ctx)
	if err != nil {
		return err
	}
	res, err := c.ReplyInThreadWithResponse(ctx, review, thread, api.ReplyRequest{Text: v.arg("text")})
	if err != nil {
		return err
	}
	if res.JSON201 == nil {
		if res.JSON422 != nil {
			return errors.New(res.JSON422.Message)
		}
		return refusal(res.JSON404, nil, res.Status(), res.Body)
	}
	_, err = fmt.Fprintf(stdout, "Replied in thread %d of %s.\n%s%s%s", thread, review, feedback.Passages(res.JSON201.Passages),
		feedback.WaitReminder(cmdline.Self(), review, res.JSON201.Listening, false), feedback.EditsNotice(cmdline.Self(), review, res.JSON201.UnreadEdits, false))
	return err
}

func runResolve(ctx context.Context, stdout io.Writer, v values) error {
	review := v.arg("review")
	thread, err := threadID(v)
	if err != nil {
		return err
	}
	c, err := connect(ctx)
	if err != nil {
		return err
	}
	res, err := c.ResolveThreadWithResponse(ctx, review, thread)
	if err != nil {
		return err
	}
	if res.JSON200 == nil {
		return refusal(res.JSON404, nil, res.Status(), res.Body)
	}
	_, err = fmt.Fprintf(stdout, "Resolved thread %d of %s.\n%s%s", thread, review,
		feedback.WaitReminder(cmdline.Self(), review, res.JSON200.Listening, false), feedback.EditsNotice(cmdline.Self(), review, res.JSON200.UnreadEdits, false))
	return err
}

// discardGuestComments is shit finish's flag, which the daemon's refusal names.
const discardGuestComments = "discard-guest-comments"

func runFinish(ctx context.Context, stdout io.Writer, v values) error {
	review := v.arg("review")
	c, err := connect(ctx)
	if err != nil {
		return err
	}
	params := &api.FinishReviewParams{}
	if discard := v.flagBool(discardGuestComments); discard {
		params.DiscardGuestComments = &discard
	}
	res, err := c.FinishReviewWithResponse(ctx, review, params)
	if err != nil {
		return err
	}
	if res.StatusCode() != 204 {
		return refusal(res.JSON404, res.JSON409, res.Status(), res.Body)
	}
	_, err = fmt.Fprintf(stdout, "Finished review %s: it is deleted.\n", review)
	return err
}

// threadID is v's <thread>.
func threadID(v values) (int64, error) {
	arg := v.arg("thread")
	id, err := strconv.ParseInt(arg, 10, 64)
	if err != nil || id <= 0 {
		return 0, v.usageError(fmt.Sprintf("thread %q: want a thread's number", arg))
	}
	return id, nil
}

// refusal is the error of a response the daemon refused, with its message.
func refusal(notFound, conflict *api.Refusal, status string, body []byte) error {
	switch {
	case notFound != nil:
		return errors.New(notFound.Message)
	case conflict != nil:
		return errors.New(conflict.Message)
	}
	return fmt.Errorf("the daemon answered %s %s", status, body)
}
