package cmd

import (
	"bufio"
	"encoding/json"
	"fmt"
	"os"
	"runtime"
	"strings"

	"github.com/cloudmail-hq/cloudmail/cli/internal/fail"
	"github.com/cloudmail-hq/cloudmail/cli/internal/output"
	"github.com/spf13/cobra"
	"github.com/spf13/pflag"
	"golang.org/x/term"
)

// Help presentation, confirmation prompts, and the error rendering shared across
// the tree.

// helpTemplate replaces cobra's default.
//
// Two additions matter. Subcommands are labelled "Resources" rather than
// "Available Commands", which tells a reader that the next word is a noun and the
// one after it is a verb. And the footer names the two introspection commands, so
// a caller who lands on --help learns that a machine-readable description exists
// without having to guess its name.
const helpTemplate = `{{with (or .Long .Short)}}{{. | trimTrailingWhitespaces}}

{{end}}{{if or .Runnable .HasSubCommands}}{{.UsageString}}{{end}}`

const usageTemplate = `Usage:{{if .Runnable}}
  {{.UseLine}}{{end}}{{if .HasAvailableSubCommands}}
  {{.CommandPath}} <command> [flags]{{end}}
{{if gt (len .Aliases) 0}}
Aliases:
  {{.NameAndAliases}}
{{end}}{{if .HasExample}}
Examples:
{{.Example}}
{{end}}{{if .HasAvailableSubCommands}}
{{if .HasParent}}Commands:{{else}}Resources:{{end}}{{range .Commands}}{{if (or .IsAvailableCommand (eq .Name "help"))}}
  {{rpad .Name .NamePadding }} {{.Short}}{{end}}{{end}}
{{end}}{{if .HasAvailableLocalFlags}}
Flags:
{{.LocalFlags.FlagUsages | trimTrailingWhitespaces}}
{{end}}{{if .HasAvailableInheritedFlags}}
Global flags:
{{.InheritedFlags.FlagUsages | trimTrailingWhitespaces}}
{{end}}{{if .HasAvailableSubCommands}}
Run "{{.CommandPath}} <command> --help" for details of a command.{{end}}
{{if not .HasParent}}
Exit codes:
  0  ok            5  conflict         10 dry run (nothing sent)
  1  error         6  unauthenticated  11 write refused (nothing sent)
  2  usage         7  rate limited     12 invalid request body
  3  not found     8  network          13 payload too large
  4  denied        9  server error     130 interrupted

Environment:
  CLOUDMAIL_BASE_URL      deployment root
  CLOUDMAIL_MAILBOX       default mailbox
  CLOUDMAIL_TOKEN         API token (ttk_...), sent as Authorization: Bearer
  CLOUDMAIL_TOKEN_FILE    file holding the API token
  CLOUDMAIL_CLIENT_ID     legacy Access service token client id
  CLOUDMAIL_CLIENT_SECRET legacy Access service token client secret
  CLOUDMAIL_OUTPUT        default output format
  CLOUDMAIL_READ_ONLY     set to 1 to refuse every mutation
  NO_COLOR               disable colour

For programs:
  cloudmail guide         orientation written for an automated caller
  cloudmail schema        the whole command tree as JSON
{{end}}`

func applyHelpTemplates(root *cobra.Command) {
	root.SetHelpTemplate(helpTemplate)
	root.SetUsageTemplate(usageTemplate)
	// Applied to the root only; cobra propagates both templates to children,
	// which is what keeps every page in the tree looking the same.
}

// ── Confirmation ───────────────────────────────────────────────────

func isStdinTerminal() bool { return term.IsTerminal(int(os.Stdin.Fd())) }

// promptYesNo asks at the terminal.
//
// An irreversible action defaults to no and requires the word "yes" rather than
// accepting a bare "y". The extra keystrokes are the point: a reflexive keypress
// should not be able to empty a Trash, and requiring a whole word forces the
// reader to have read the question.
func promptYesNo(w *output.Writer, prompt string, irreversible bool) error {
	errOut := w.ErrOut()

	if irreversible {
		fmt.Fprintf(errOut, "%s %s\n", w.Red("This cannot be undone:"), prompt)
		fmt.Fprintf(errOut, "Type %s to continue, anything else to stop: ", w.Bold("yes"))
	} else {
		fmt.Fprintf(errOut, "%s [y/N]: ", prompt)
	}

	line, err := bufio.NewReader(os.Stdin).ReadString('\n')
	if err != nil {
		// EOF here means the terminal went away mid-prompt. Treated as a refusal:
		// the safe reading of "no answer" is no.
		return fail.Refusedf("cancelled")
	}
	answer := strings.ToLower(strings.TrimSpace(line))

	if irreversible {
		if answer != "yes" {
			return fail.Refusedf("cancelled")
		}
		return nil
	}
	if answer == "y" || answer == "yes" {
		return nil
	}
	return fail.Refusedf("cancelled")
}

// marshalError renders a fail.Error as JSON for the error stream.
func marshalError(e *fail.Error) ([]byte, error) {
	enc, err := json.MarshalIndent(e, "", "  ")
	if err != nil {
		return nil, err
	}
	return enc, nil
}

// ── Shared command plumbing ────────────────────────────────────────

// exampleBlock indents examples consistently. cobra prints the Example field
// verbatim, so the indentation has to be in the string.
func exampleBlock(lines ...string) string {
	var b strings.Builder
	for i, l := range lines {
		if i > 0 {
			b.WriteByte('\n')
		}
		if l == "" {
			continue
		}
		b.WriteString("  ")
		b.WriteString(l)
	}
	return b.String()
}

// group builds a noun command: a container whose children are the verbs.
//
// A bare noun runs help rather than erroring. `cloudmail mail` is not a mistake,
// it is someone asking what mail can do, and answering the question is more
// useful than complaining that a subcommand is required.
func group(use, short, long string, examples ...string) *cobra.Command {
	c := &cobra.Command{
		Use:   use,
		Short: short,
		Long:  strings.TrimSpace(long),
		// A mistyped verb gets the nearest real one. cobra's own message omits the
		// suggestion here, because a runnable parent turns the unknown verb into a
		// stray argument rather than a failed lookup.
		Args: groupArgs,
		RunE: func(c *cobra.Command, _ []string) error { return c.Help() },
	}
	if len(examples) > 0 {
		c.Example = exampleBlock(examples...)
	}
	return c
}

// groupArgs rejects an unrecognised verb under a noun, suggesting the nearest one.
func groupArgs(c *cobra.Command, args []string) error {
	if len(args) == 0 {
		return nil
	}
	e := fail.Usagef("`%s` has no %q command", c.CommandPath(), args[0])
	if r, ok := redirectFor(c.CommandPath(), args[0]); ok {
		return e.WithRemediation("%s", r)
	}
	if best, ok := nearestCommand(c, args[0]); ok {
		return e.WithRemediation("did you mean `%s %s`?", c.CommandPath(), best)
	}
	return e.WithRemediation("run `%s --help` to see what it can do", c.CommandPath())
}

// nearestCommand finds the child command whose name is closest to what was typed.
//
// Written rather than delegated to cobra's SuggestionsFor for two reasons. Cobra
// reads SuggestionsMinimumDistance from the command being searched, and that field
// is not inherited from the root, so it is zero on every subcommand and no
// suggestion is ever produced. And cobra returns matches in declaration order
// rather than by distance, so `labl` suggests whichever near-enough command happens
// to come first -- `mail` instead of `label`. A wrong suggestion is worse than none,
// because it sends the reader off to the wrong page.
func nearestCommand(c *cobra.Command, typed string) (string, bool) {
	const maxDistance = 3

	typed = strings.ToLower(typed)
	best, bestScore := "", maxDistance+1

	// A verb another CLI uses for the same thing beats any spelling match:
	// `approval get` means `approval show`, though `edit` is fewer letters away.
	for _, want := range verbSynonyms[typed] {
		for _, sub := range c.Commands() {
			if !sub.Hidden && sub.Name() == want {
				return want, true
			}
		}
	}

	consider := func(candidate, name string) {
		lower := strings.ToLower(candidate)
		score := levenshtein(typed, lower)
		// A candidate that starts with, or is contained in, what was typed is
		// almost always what was meant -- `lis` for `list`, `del` for `delete` --
		// so it beats a pure edit-distance match.
		if strings.HasPrefix(lower, typed) || strings.Contains(lower, typed) {
			score = 0
		}
		if score < bestScore {
			best, bestScore = name, score
		}
	}

	for _, sub := range c.Commands() {
		if sub.Hidden || sub.Name() == "help" {
			continue
		}
		consider(sub.Name(), sub.Name())
		for _, alias := range sub.Aliases {
			consider(alias, sub.Name())
		}
	}
	if bestScore > maxDistance {
		return "", false
	}
	return best, true
}

// levenshtein returns the edit distance between two strings.
//
// Two rolling rows rather than a full matrix: command names are short, but there is
// no reason to allocate len(a)*len(b) for a value that only ever needs the previous
// row.
func levenshtein(a, b string) int {
	ar, br := []rune(a), []rune(b)
	if len(ar) == 0 {
		return len(br)
	}
	if len(br) == 0 {
		return len(ar)
	}

	prev := make([]int, len(br)+1)
	curr := make([]int, len(br)+1)
	for j := range prev {
		prev[j] = j
	}

	for i := 1; i <= len(ar); i++ {
		curr[0] = i
		for j := 1; j <= len(br); j++ {
			cost := 1
			if ar[i-1] == br[j-1] {
				cost = 0
			}
			curr[j] = min3(curr[j-1]+1, prev[j]+1, prev[j-1]+cost)
		}
		prev, curr = curr, prev
	}
	return prev[len(br)]
}

func min3(a, b, c int) int {
	if b < a {
		a = b
	}
	if c < a {
		a = c
	}
	return a
}

// boolFlag reads a tri-state boolean from a pair of opposing flags.
//
// Filters need three states: match, do not match, and do not filter. Two boolean
// flags express that honestly -- `--unread` and `--read` -- whereas a single
// `--unread=false` conflates "show me read mail" with "show me everything" and
// leaves a caller unable to say the latter.
func boolFlag(c *cobra.Command, positive, negative string) *bool {
	if c.Flags().Changed(positive) {
		v := true
		return &v
	}
	if negative != "" && c.Flags().Changed(negative) {
		v := false
		return &v
	}
	return nil
}

// mustMailbox resolves the mailbox for a command, failing usefully when there is
// none.
func (a *App) mustMailbox() (string, error) {
	mb := strings.TrimSpace(a.Cfg.Mailbox)
	if mb != "" {
		return mb, nil
	}
	return "", fail.Usagef("no mailbox specified").
		WithRemediation("pass --mailbox you@example.com, " +
			"set a default with `cloudmail config set mailbox you@example.com`, " +
			"or export CLOUDMAIL_MAILBOX. " +
			"See what you can reach with `cloudmail mailbox list`")
}

// previewResult renders a dry-run preview as the command's output.
//
// The preview is the result in this case, so it goes to stdout in the requested
// format rather than being narrated to stderr. A caller can then read exactly what
// would have been sent and decide whether to commit -- which is only possible if
// the preview is data.
func previewResult(p any) output.Result {
	return output.Result{
		Data:    p,
		Summary: "dry run: nothing was sent",
	}
}

// verbSynonyms maps a verb agents commonly guess to the verbs this CLI uses for
// the same job, in order of preference. Taken from the commands agents typed in
// practice (`approval get`, `attachment download`, `sending status`, `config
// list`); a synonym only applies where the target verb exists.
var verbSynonyms = map[string][]string{
	"get":      {"show"},
	"show":     {"get"},
	"view":     {"show", "get"},
	"display":  {"show", "get"},
	"info":     {"show", "get", "status"},
	"describe": {"show", "get"},
	"fetch":    {"get", "show"},
	"download": {"get"},
	"ls":       {"list"},
	"all":      {"list"},
	"rm":       {"delete"},
	"remove":   {"delete"},
	"del":      {"delete"},
	"new":      {"create"},
	"add":      {"create"},
	"edit":     {"update"},
	"status":   {"health", "show"},
	"check":    {"health", "verify"},
}

// redirects answers guesses that name a command under another noun, keyed by
// the full path typed. A spelling match cannot find these, because the right
// command is not a sibling of what was typed.
var redirects = map[string]string{
	"cloudmail whoami":           "did you mean `cloudmail auth whoami`?",
	"cloudmail login":            "did you mean `cloudmail auth login`?",
	"cloudmail logout":           "did you mean `cloudmail auth logout`?",
	"cloudmail profile":          "profiles are configuration: `cloudmail config profiles` lists them, `--profile <name>` picks one",
	"cloudmail profiles":         "profiles are configuration: `cloudmail config profiles` lists them, `--profile <name>` picks one",
	"cloudmail send":             "did you mean `cloudmail mail send`?",
	"cloudmail reply":            "did you mean `cloudmail mail reply`?",
	"cloudmail forward":          "did you mean `cloudmail mail forward`?",
	"cloudmail search":           "did you mean `cloudmail mail search`?",
	"cloudmail inbox":            "did you mean `cloudmail mail list --folder inbox`?",
	"cloudmail folders":          "did you mean `cloudmail folder list`?",
	"cloudmail threads":          "did you mean `cloudmail thread get <thread-id>`? Threads are listed by `cloudmail mail list --threaded`",
	"cloudmail drafts":           "did you mean `cloudmail draft list`?",
	"cloudmail approvals":        "did you mean `cloudmail approval list`?",
	"cloudmail mail folders":     "did you mean `cloudmail folder list`?",
	"cloudmail mail folder":      "did you mean `cloudmail folder list`?",
	"cloudmail mail thread":      "did you mean `cloudmail thread get <thread-id>`?",
	"cloudmail mail draft":       "did you mean `cloudmail draft create`?",
	"cloudmail mail drafts":      "did you mean `cloudmail draft list`?",
	"cloudmail mail attachments": "did you mean `cloudmail attachment list <message-id>`?",
	"cloudmail mail attachment":  "did you mean `cloudmail attachment get <message-id> <attachment-id>`?",
	"cloudmail auth profiles":    "did you mean `cloudmail config profiles`?",
	"cloudmail auth token":       "tokens are managed with `cloudmail token list|create|revoke`; `cloudmail auth status` shows the one in use",
	"cloudmail config list":      "did you mean `cloudmail config show`?",
}

// upgradeWords are what people type to update the CLI itself. `cloudmail
// updates` is the deployment's update status, a different thing, so the answer
// names both rather than steering to the nearest spelling.
var upgradeWords = map[string]bool{"update": true, "upgrade": true, "self-update": true, "selfupdate": true}

// redirectFor returns the remediation for a known wrong guess under parent.
func redirectFor(parent, typed string) (string, bool) {
	typed = strings.ToLower(typed)
	if parent == "cloudmail" && upgradeWords[typed] {
		return "the CLI does not update itself; to install the latest release, run: " +
			updateHint(runtime.GOOS) + " (`cloudmail updates` shows the deployment's own updates)", true
	}
	r, ok := redirects[parent+" "+typed]
	return r, ok
}

// flagSynonyms maps a body or address flag agents guess to the ones commands
// here take. `mail reply --body` and `approval revise --html-file` were the
// common misses: the body flags differ between send, draft and revise.
var flagSynonyms = map[string][]string{
	"body":          {"text", "html", "body", "body-file", "markdown"},
	"message":       {"text", "body", "body-file"},
	"content":       {"text", "body", "body-file"},
	"text":          {"text", "body", "body-file"},
	"html":          {"html", "body", "body-file"},
	"text-file":     {"body-file"},
	"html-file":     {"html-file", "body-file"},
	"file":          {"body-file", "attach"},
	"attachment":    {"attach"},
	"from-email":    {"from"},
	"recipient":     {"to"},
	"title":         {"subject"},
	"json":          {"json"},
	"format":        {"output"},
	"mailbox-id":    {"mailbox"},
	"all-mailboxes": {"all"},
}

// unknownFlagName pulls the flag out of pflag's "unknown flag: --x" or
// "unknown shorthand flag: 'x' in -x" message.
func unknownFlagName(msg string) string {
	const long = "unknown flag: --"
	if i := strings.Index(msg, long); i >= 0 {
		name := msg[i+len(long):]
		if j := strings.IndexAny(name, " ="); j >= 0 {
			name = name[:j]
		}
		return name
	}
	return ""
}

// flagSuggestions lists the flags of c that a mistyped --name most likely meant.
func flagSuggestions(c *cobra.Command, name string) []string {
	name = strings.ToLower(name)
	has := func(n string) bool { return c.Flags().Lookup(n) != nil }
	seen := map[string]bool{}
	var out []string
	add := func(n string) {
		if !seen[n] && n != name && has(n) {
			seen[n] = true
			out = append(out, "--"+n)
		}
	}
	for _, n := range flagSynonyms[name] {
		add(n)
	}
	if len(out) == 0 {
		best, bestScore := "", 3
		c.Flags().VisitAll(func(f *pflag.Flag) {
			if f.Hidden {
				return
			}
			score := levenshtein(name, f.Name)
			if strings.HasPrefix(f.Name, name) || strings.HasPrefix(name, f.Name) {
				score = 1
			}
			if score < bestScore {
				best, bestScore = f.Name, score
			}
		})
		if best != "" {
			add(best)
		}
	}
	return out
}

// flagError turns pflag's error into a usage error that names the likely flag.
func flagError(c *cobra.Command, err error) error {
	e := fail.Usagef("%s", err.Error())
	if name := unknownFlagName(err.Error()); name != "" {
		if s := flagSuggestions(c, name); len(s) > 0 {
			return e.WithRemediation("did you mean %s? `%s --help` lists every flag it takes",
				strings.Join(s, " or "), c.CommandPath())
		}
	}
	return e.WithRemediation("run `%s --help` to see the flags it takes", c.CommandPath())
}
