package cmd

import (
	"bytes"
	"strings"
	"testing"

	"github.com/spf13/cobra"
)

// Every command's --help must render. A template field cobra lacks fails only
// at run time, and only for commands that reach that branch (those with
// aliases), so walk the whole tree.
func TestEveryHelpPageRenders(t *testing.T) {
	t.Setenv("CLOUDMAIL_CONFIG_DIR", t.TempDir())
	root, _ := NewRootCommand()
	var paths [][]string
	var walk func(c *cobra.Command, path []string)
	walk = func(c *cobra.Command, path []string) {
		paths = append(paths, path)
		for _, sub := range c.Commands() {
			if sub.Hidden || sub.Name() == "help" {
				continue
			}
			walk(sub, append(append([]string(nil), path...), sub.Name()))
		}
	}
	walk(root, nil)
	for _, p := range paths {
		r, _ := NewRootCommand()
		var out bytes.Buffer
		r.SetOut(&out)
		r.SetErr(&out)
		r.SetArgs(append(append([]string(nil), p...), "--help"))
		if err := r.Execute(); err != nil {
			t.Errorf("%s --help: %v", strings.Join(p, " "), err)
		}
	}
	if len(paths) < 50 {
		t.Errorf("walked only %d commands", len(paths))
	}

	r, _ := NewRootCommand()
	var out bytes.Buffer
	r.SetOut(&out)
	r.SetArgs([]string{"approval", "show", "--help"})
	_ = r.Execute()
	if !strings.Contains(out.String(), "show, get") {
		t.Errorf("approval show --help does not list its alias:\n%s", out.String())
	}
}
