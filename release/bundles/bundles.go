// Package bundles says what the web's bundles are, for the tools that read the lists of the npm packages in them, which
// their builds write to web/shipped (web/shippedPackages.ts).
package bundles

// Names are the bundles, each with its list, <name>.json.
var Names = []string{"app", "worker", "demo", "site"}

// BuildTools are the packages whose code in the bundles is only what they add to a build, which uses none of their
// dependencies.
var BuildTools = []string{"vite", "vite-plugin-pwa"}
