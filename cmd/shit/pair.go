package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"runtime"
	"slices"
	"strings"
	"text/tabwriter"
	"time"

	"golang.org/x/term"

	"github.com/alijdens/shit-observer/internal/api"
	"github.com/alijdens/shit-observer/internal/cmdline"
)

// The owner's commands of pairing: only the OS user runs
// them, so only the OS user adds or removes paired browsers.

// pairPoll is how often pair checks on its link: often enough that a request shows as the browser opens
// the link.
const pairPoll = 250 * time.Millisecond

// terminal returns where the owner types codes, and whether it is a terminal: when an agent runs
// `shit pair`, it isn't, and the owner approves another way. Tests replace it.
var terminal = func() (io.Reader, bool) {
	return os.Stdin, term.IsTerminal(int(os.Stdin.Fd()))
}

const pairDescription = `Prints a link and opens it in your browser (unless --no-browser), then each browser that opens it and
asks to pair, with the code it shows. On a terminal, type the code your browser shows to pair it;
otherwise approve it with ` + "`shit approve <code>`" + `. Exits once a browser is paired or the link
expires.

With --requests --json, prints the pending requests of every open link as JSON lines as they come
("pending") and go ("ended"), until interrupted.`

func runPair(ctx context.Context, stdout io.Writer, v values) error {
	browser := !v.flagBool("no-browser")
	switch requests := v.flagBool("requests"); {
	case requests != v.flagBool("json"):
		return v.usageError("--requests and --json go together")
	case requests && !browser:
		return v.usageError("--no-browser doesn't go with --requests")
	case requests:
		return watchRequests(ctx, stdout)
	}
	c, err := connect(ctx)
	if err != nil {
		return err
	}
	created, err := c.CreatePairingOfferWithResponse(ctx)
	if err != nil {
		return err
	}
	if created.JSON201 == nil {
		return fmt.Errorf("creating the link: %s %s", created.Status(), created.Body)
	}
	offer := created.JSON201
	if _, err := fmt.Fprintf(stdout, "Open: %s\nWaiting for a browser…\n", offer.Link); err != nil {
		return err
	}
	if browser {
		// The link is printed already, so a browser that doesn't open is no failure.
		openBrowser(offer.Link)
	}
	var codes <-chan string
	if in, ok := terminal(); ok {
		codes = lines(in)
	}
	return watchOffer(ctx, &pairOutput{w: stdout}, c, offer.Id, codes)
}

// lines sends the lines read from r, and is closed at its end.
func lines(r io.Reader) <-chan string {
	ch := make(chan string)
	go func() {
		defer close(ch)
		s := bufio.NewScanner(r)
		for s.Scan() {
			ch <- s.Text()
		}
	}()
	return ch
}

// pairOutput ends the prompt's line before anything else is printed after it.
type pairOutput struct {
	w        io.Writer
	prompted bool
}

func (o *pairOutput) printf(format string, a ...any) error {
	if o.prompted {
		o.prompted = false
		if _, err := io.WriteString(o.w, "\n"); err != nil {
			return err
		}
	}
	_, err := fmt.Fprintf(o.w, format, a...)
	return err
}

func (o *pairOutput) prompt() error {
	if err := o.printf("Type the code your browser shows: "); err != nil {
		return err
	}
	o.prompted = true
	return nil
}

// watchOffer prints each request the offer with id gets, and returns once one is approved, or fails once
// the offer expired or is forgotten. With codes (the lines the owner types on a terminal), it approves
// the request whose browser shows the code typed.
func watchOffer(ctx context.Context, out *pairOutput, c *api.ClientWithResponses, id string, codes <-chan string) error {
	t := time.NewTicker(pairPoll)
	defer t.Stop()
	shown := map[string]bool{}
	for {
		res, err := c.GetPairingOfferWithResponse(ctx, id)
		if err != nil {
			return err
		}
		if res.StatusCode() == http.StatusNotFound {
			return fmt.Errorf("the link is gone: the daemon restarted. Run `%s pair` again", cmdline.Self())
		}
		st := res.JSON200
		if st == nil {
			return fmt.Errorf("checking the link: %s %s", res.Status(), res.Body)
		}
		switch st.State {
		case api.PairingOfferStatusStateApproved:
			return out.paired(st.Paired)
		case api.PairingOfferStatusStateExpired:
			return fmt.Errorf("the link expired before a browser was paired. Run `%s pair` again", cmdline.Self())
		}
		asked := false
		for _, r := range st.Requests {
			if shown[r.Id] {
				continue
			}
			shown[r.Id], asked = true, true
			if codes != nil {
				err = out.printf("%s (%s) asks to pair, code %s.\n", r.Description, r.Address, r.Code)
			} else {
				err = out.printf("%s (%s) asks to pair, code %s: ask the owner for the code their browser shows, and approve with `%s approve <code>`\n", r.Description, r.Address, r.Code, cmdline.Self())
			}
			if err != nil {
				return err
			}
		}
		if asked && codes != nil {
			if err := out.prompt(); err != nil {
				return err
			}
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-t.C:
		case code, ok := <-codes:
			if !ok {
				codes = nil
				continue
			}
			if done, err := approveTyped(ctx, out, c, id, strings.TrimSpace(code)); done || err != nil {
				return err
			}
		}
	}
}

// approveTyped approves the request of the offer with id whose browser shows code, reporting whether it
// did; if none shows it, it says so and asks again. Only the offer's own requests count, so that an
// approval ends the offer this `shit pair` watches.
func approveTyped(ctx context.Context, out *pairOutput, c *api.ClientWithResponses, id, code string) (bool, error) {
	out.prompted = false
	if code == "" {
		return false, out.prompt()
	}
	st, err := c.GetPairingOfferWithResponse(ctx, id)
	if err != nil {
		return false, err
	}
	if st.JSON200 == nil && st.StatusCode() != http.StatusNotFound {
		return false, fmt.Errorf("checking the link: %s %s", st.Status(), st.Body)
	}
	// A forgotten offer has no requests; the next poll says it is gone.
	var requests []api.PairingRequest
	if st.JSON200 != nil {
		requests = st.JSON200.Requests
	}
	if i := slices.IndexFunc(requests, func(r api.PairingRequest) bool { return r.Code == code }); i >= 0 {
		res, err := c.ApprovePairingWithResponse(ctx, api.PairingRequestRef{Id: &requests[i].Id})
		if err != nil {
			return false, err
		}
		if res.JSON200 != nil {
			return true, out.paired(res.JSON200)
		}
		if res.JSON404 == nil {
			return false, fmt.Errorf("approving: %s %s", res.Status(), res.Body)
		}
	}
	if err := out.printf("No browser asking to pair through this link shows %s: check the code your browser shows.\n", code); err != nil {
		return false, err
	}
	return false, out.prompt()
}

func (o *pairOutput) paired(d *api.Device) error {
	if d == nil {
		return errors.New("the link was used, but the daemon didn't say by which browser")
	}
	return o.printf("✔ Paired: %s (%s)\n", d.Description, d.PairedAt.Local().Format("2006-01-02 15:04"))
}

// requestEvent is a line of `shit pair --requests --json`: a pending request that came, or one that
// ended (approved, denied, or its link used or expired).
type requestEvent struct {
	Event string `json:"event"`
	// Offer is the id of the link the request came through.
	Offer string `json:"offer"`
	api.PairingRequest
}

// watchRequests prints the pending requests of every open offer as they come and go, until ctx ends.
func watchRequests(ctx context.Context, stdout io.Writer) error {
	c, err := connect(ctx)
	if err != nil {
		return err
	}
	enc := json.NewEncoder(stdout)
	t := time.NewTicker(pairPoll)
	defer t.Stop()
	var pending []requestEvent
	for {
		res, err := c.ListPairingRequestsWithResponse(ctx)
		if ctx.Err() != nil {
			return nil
		}
		if err != nil {
			return err
		}
		if res.JSON200 == nil {
			return fmt.Errorf("listing the pairing requests: %s %s", res.Status(), res.Body)
		}
		var now []requestEvent
		for _, o := range res.JSON200.Offers {
			if o.State != api.PairingOfferStatusStateOpen {
				continue
			}
			for _, r := range o.Requests {
				now = append(now, requestEvent{Event: "pending", Offer: o.Id, PairingRequest: r})
			}
		}
		for _, e := range pending {
			if !slices.ContainsFunc(now, func(n requestEvent) bool { return n.Id == e.Id }) {
				e.Event = "ended"
				if err := enc.Encode(e); err != nil {
					return err
				}
			}
		}
		for _, e := range now {
			if !slices.ContainsFunc(pending, func(p requestEvent) bool { return p.Id == e.Id }) {
				if err := enc.Encode(e); err != nil {
					return err
				}
			}
		}
		pending = now
		select {
		case <-ctx.Done():
			return nil
		case <-t.C:
		}
	}
}

func openBrowser(url string) {
	name := "xdg-open"
	if runtime.GOOS == "darwin" {
		name = "open"
	}
	cmd := exec.Command(name, url)
	if cmd.Start() == nil {
		go cmd.Wait()
	}
}

// requestArgs and requestFlags name a pending request, for approve and deny: by its code, or by its id.
var (
	requestArgs  = []argDecl{{name: "code", description: "the code the browser asking to pair shows", optional: true}}
	requestFlags = []flagDecl{stringFlag("id", "request", "", "the request's id instead of its code, as `shit pair --requests --json` prints it")}
)

const exampleRequest = "3f9a0c1e7b42d685"

func runApprove(ctx context.Context, stdout io.Writer, v values) error {
	ref, err := requestRef(v)
	if err != nil {
		return err
	}
	c, err := connect(ctx)
	if err != nil {
		return err
	}
	res, err := c.ApprovePairingWithResponse(ctx, ref)
	if err != nil {
		return err
	}
	if res.JSON200 == nil {
		return refusal(res.JSON404, res.JSON422, res.Status(), res.Body)
	}
	_, err = fmt.Fprintf(stdout, "✔ Paired: %s (%s)\n", res.JSON200.Description, res.JSON200.PairedAt.Local().Format("2006-01-02 15:04"))
	return err
}

func runDeny(ctx context.Context, stdout io.Writer, v values) error {
	ref, err := requestRef(v)
	if err != nil {
		return err
	}
	c, err := connect(ctx)
	if err != nil {
		return err
	}
	res, err := c.DenyPairingWithResponse(ctx, ref)
	if err != nil {
		return err
	}
	if res.JSON200 == nil {
		return refusal(res.JSON404, res.JSON422, res.Status(), res.Body)
	}
	r := res.JSON200
	_, err = fmt.Fprintf(stdout, "Denied: %s (%s), code %s\n", r.Description, r.Address, r.Code)
	return err
}

// requestRef is the pending request v names: by its <code>, or by --id.
func requestRef(v values) (api.PairingRequestRef, error) {
	code, id := v.arg("code"), v.flagString("id")
	switch {
	case code != "" && id != "":
		return api.PairingRequestRef{}, v.usageError("give the code or --id, not both")
	case code != "":
		return api.PairingRequestRef{Code: &code}, nil
	case id != "":
		return api.PairingRequestRef{Id: &id}, nil
	}
	return api.PairingRequestRef{}, v.usageError("missing argument <code>, or --id")
}

func runDevices(ctx context.Context, stdout io.Writer, _ values) error {
	c, err := connect(ctx)
	if err != nil {
		return err
	}
	res, err := c.ListDevicesWithResponse(ctx)
	if err != nil {
		return err
	}
	if res.JSON200 == nil {
		return fmt.Errorf("listing the paired browsers: %s %s", res.Status(), res.Body)
	}
	ds := res.JSON200.Devices
	if len(ds) == 0 {
		_, err := fmt.Fprintf(stdout, "No browser is paired with this instance: run `%s pair` to pair one.\n", cmdline.Self())
		return err
	}
	w := tabwriter.NewWriter(stdout, 0, 0, 2, ' ', 0)
	fmt.Fprintln(w, "ID\tDESCRIPTION\tPAIRED\tLAST SEEN")
	for _, d := range ds {
		seen := "never"
		if d.LastSeen != nil {
			seen = d.LastSeen.Local().Format("2006-01-02 15:04")
		}
		fmt.Fprintf(w, "%s\t%s\t%s\t%s\n", d.Id, d.Description, d.PairedAt.Local().Format("2006-01-02 15:04"), seen)
	}
	return w.Flush()
}

func runDevicesRevoke(ctx context.Context, stdout io.Writer, v values) error {
	id, all := v.arg("id"), v.flagBool("all")
	switch {
	case id != "" && all:
		return v.usageError("give an id or --all, not both")
	case all:
		return revokeAllDevices(ctx, stdout)
	case id != "":
		return revokeDevice(ctx, stdout, id)
	}
	return v.usageError("missing argument <id>, or --all")
}

func revokeDevice(ctx context.Context, stdout io.Writer, id string) error {
	c, err := connect(ctx)
	if err != nil {
		return err
	}
	res, err := c.RevokeDeviceWithResponse(ctx, id)
	if err != nil {
		return err
	}
	if res.JSON200 == nil {
		return refusal(res.JSON404, nil, res.Status(), res.Body)
	}
	return printRevocation(stdout, *res.JSON200)
}

// count is n of what noun names, such as "1 review" or "2 reviews".
func count(n int, noun string) string {
	if n != 1 {
		noun += "s"
	}
	return fmt.Sprintf("%d %s", n, noun)
}

func printRevocation(w io.Writer, r api.Revocation) error {
	for _, d := range r.Devices {
		if _, err := fmt.Fprintf(w, "Revoked: %s (%s)\n", d.Description, d.Id); err != nil {
			return err
		}
	}
	if r.StoppedShares > 0 {
		if _, err := fmt.Fprintf(w, "Stopped sharing: %s\n", count(r.StoppedShares, "review")); err != nil {
			return err
		}
	}
	if r.ForgottenGuests > 0 {
		if _, err := fmt.Fprintf(w, "No longer always let in: %s\n", count(r.ForgottenGuests, "guest")); err != nil {
			return err
		}
	}
	return nil
}

func revokeAllDevices(ctx context.Context, stdout io.Writer) error {
	c, err := connect(ctx)
	if err != nil {
		return err
	}
	res, err := c.RevokeAllDevicesWithResponse(ctx)
	if err != nil {
		return err
	}
	if res.JSON200 == nil {
		return fmt.Errorf("revoking the paired browsers: %s %s", res.Status(), res.Body)
	}
	if len(res.JSON200.Devices) == 0 {
		if _, err := io.WriteString(stdout, "No browser was paired with this instance.\n"); err != nil {
			return err
		}
	}
	return printRevocation(stdout, *res.JSON200)
}
