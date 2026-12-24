package config

import "slices"

// TestTerminalSetting is the name of the setting DeclareTestTerminalSetting declares.
const TestTerminalSetting = "test.terminal"

// DeclareTestTerminalSetting declares the bool terminal setting TestTerminalSetting, starting false, until
// the cleanup it registers on t runs, so tests outside the package reach a terminal setting before the
// config has one. It returns what the setting holds as the running config changes it.
func DeclareTestTerminalSetting(t interface{ Cleanup(func()) }) *bool {
	v := new(bool)
	old := settings
	settings = append(slices.Clip(old), setting{
		table: "test", key: "terminal", kind: boolKind, by: byTerminal,
		def:   constant(false),
		field: func(*Config) any { return v },
	})
	t.Cleanup(func() { settings = old })
	return v
}
