package reviews

import (
	"encoding/json"
	"maps"
	"os"
	"slices"
	"testing"
)

// The cases the page runs too (web/src/frame/render.test.ts), so both find the same images.
func TestEmbeddedImages(t *testing.T) {
	var file struct {
		Cases []struct {
			Name   string   `json:"name"`
			Doc    string   `json:"doc"`
			Images []string `json:"images"`
		} `json:"cases"`
	}
	b, err := os.ReadFile("testdata/embedded-images.json")
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(b, &file); err != nil {
		t.Fatal(err)
	}
	for _, c := range file.Cases {
		t.Run(c.Name, func(t *testing.T) {
			got := slices.Sorted(maps.Keys(embeddedImages([]byte(c.Doc))))
			if want := slices.Sorted(slices.Values(c.Images)); !slices.Equal(got, want) {
				t.Errorf("the images of %q = %q, want %q", c.Doc, got, want)
			}
		})
	}
}
