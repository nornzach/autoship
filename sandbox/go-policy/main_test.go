package main

import (
	"strings"
	"testing"
)

const baseline = `package calc

import "strings"

func Trim(s string) string { return strings.TrimSpace(s) }
`

func allowed() map[string]bool { return map[string]bool{"strings": true, "llmcalc/calc": true} }

func TestAllowsEquivalentEdit(t *testing.T) {
	after := strings.Replace(baseline, "strings.TrimSpace(s)", "strings.TrimSpace(s) + \"\"", 1)
	if problems := checkEdit(edit{Path: "calc/calc.go", Before: baseline, After: after}, allowed()); len(problems) != 0 {
		t.Fatalf("expected no violations, got %v", problems)
	}
}

func TestRejectsNewImport(t *testing.T) {
	after := strings.Replace(baseline, `import "strings"`, "import (\n\"strings\"\n\"os/exec\"\n)", 1)
	problems := checkEdit(edit{Path: "calc/calc.go", Before: baseline, After: after}, allowed())
	if len(problems) != 1 || problems[0].Rule != "import_not_allowed" {
		t.Fatalf("expected import_not_allowed, got %v", problems)
	}
}

func TestRejectsUnsafeAndPackageChange(t *testing.T) {
	after := strings.Replace(baseline, `import "strings"`, "import \"unsafe\"", 1)
	after = strings.Replace(after, "package calc", "package other", 1)
	problems := checkEdit(edit{Path: "calc/calc.go", Before: baseline, After: after}, allowed())
	rules := map[string]bool{}
	for _, problem := range problems {
		rules[problem.Rule] = true
	}
	if !rules["forbidden_import"] || !rules["package_changed"] {
		t.Fatalf("expected forbidden_import and package_changed, got %v", problems)
	}
}

func TestRejectsAddedDirective(t *testing.T) {
	after := "//go:embed secrets.txt\n" + baseline
	problems := checkEdit(edit{Path: "calc/calc.go", Before: baseline, After: after}, allowed())
	if len(problems) != 1 || problems[0].Rule != "directive_added" {
		t.Fatalf("expected directive_added, got %v", problems)
	}
}

func TestRejectsBrokenSyntax(t *testing.T) {
	problems := checkEdit(edit{Path: "calc/calc.go", Before: baseline, After: "package calc\nfunc {"}, allowed())
	if len(problems) != 1 || problems[0].Rule != "edited_parse_failed" {
		t.Fatalf("expected edited_parse_failed, got %v", problems)
	}
}