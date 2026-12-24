package placement

import (
	"fmt"
	"math/rand/v2"
	"testing"
)

// BenchmarkMapNewVersion is what placing a review's threads in a new version costs: 500 threads on a 1 MiB doc with
// edits scattered through it, each placed thread's text cut out and compared with its quote, as the caller does.
func BenchmarkMapNewVersion(b *testing.B) {
	r := rand.New(rand.NewPCG(3, 4))
	vocab := make([]string, 3000)
	for i := range vocab {
		vocab[i] = fmt.Sprintf("w%dx", i)
	}
	var d doc
	for n := 0; n < 1<<20; n += len(d[len(d)-1]) + 1 {
		d = append(d, vocab[r.IntN(len(vocab))])
	}
	// One edit about every 2 KB.
	nd, _ := d.edit(r, func(i int) bool { return i%300 == 0 })
	oldText, words := d.render(r, 0, 0)
	newText, _ := nd.render(r, 0, 0)
	ranges := make([]Range, 500)
	for i := range ranges {
		w := r.IntN(len(words) - 20)
		ranges[i] = Range{words[w].Start, words[w+1+r.IntN(15)].End}
	}
	quotes := make([]string, len(ranges))
	for i, rg := range ranges {
		quotes[i], _ = Slice(oldText, rg)
	}
	s := DefaultSettings()
	b.ResetTimer()
	for range b.N {
		for i, p := range Map(oldText, ranges, newText, s) {
			if p.Range != nil && p.State != Moved {
				Compare(quotes[i], p.Text, s)
			}
		}
	}
}
