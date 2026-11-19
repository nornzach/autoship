// Syntactic source prechecks do not authenticate output from the test process.
package main

import (
	"encoding/json"
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"io"
	"os"
	"sort"
	"strconv"
	"strings"
	"unicode"
)

type edit struct {
	Path   string `json:"path"`
	Before string `json:"before"`
	After  string `json:"after"`
}

type acceptanceInput struct {
	Path       string `json:"path"`
	TestPrefix string `json:"testPrefix"`
}

type input struct {
	Module         string            `json:"module"`
	AllowedImports []string          `json:"allowedImports"`
	Edits          []edit            `json:"edits"`
	Files          map[string]string `json:"files"`
	Acceptance     *acceptanceInput  `json:"acceptance"`
}

type violation struct {
	Path   string `json:"path"`
	Rule   string `json:"rule"`
	Detail string `json:"detail"`
}

func directives(source string) map[string]bool {
	found := map[string]bool{}
	for _, line := range strings.Split(source, "\n") {
		trimmed := strings.TrimSpace(line)
		if strings.HasPrefix(trimmed, "//go:") || strings.HasPrefix(trimmed, "// +build") {
			found[trimmed] = true
		}
	}
	return found
}

func checkEdit(item edit, allowed map[string]bool) []violation {
	var problems []violation
	add := func(rule, detail string) {
		problems = append(problems, violation{Path: item.Path, Rule: rule, Detail: detail})
	}
	fset := token.NewFileSet()
	before, err := parser.ParseFile(fset, item.Path, item.Before, parser.ParseComments)
	if err != nil {
		add("baseline_parse_failed", err.Error())
		return problems
	}
	after, err := parser.ParseFile(fset, item.Path, item.After, parser.ParseComments)
	if err != nil {
		add("edited_parse_failed", err.Error())
		return problems
	}
	if before.Name.Name != after.Name.Name {
		add("package_changed", after.Name.Name)
	}
	problems = append(problems, checkImports(item.Path, after, allowed, false)...)
	problems = append(problems, checkInitialization(item.Path, after)...)
	beforeDirectives := directives(item.Before)
	for directive := range directives(item.After) {
		if !beforeDirectives[directive] {
			add("directive_added", directive)
		}
	}
	return problems
}

func checkImports(path string, file *ast.File, allowed map[string]bool, allowTesting bool) []violation {
	var problems []violation
	for _, imp := range file.Imports {
		importPath, err := strconv.Unquote(imp.Path.Value)
		if err != nil {
			problems = append(problems, violation{Path: path, Rule: "invalid_import", Detail: imp.Path.Value})
			continue
		}
		if importPath == "unsafe" || importPath == "C" {
			problems = append(problems, violation{Path: path, Rule: "forbidden_import", Detail: importPath})
		} else if !allowed[importPath] && !(allowTesting && importPath == "testing") {
			problems = append(problems, violation{Path: path, Rule: "import_not_allowed", Detail: importPath})
		}
	}
	return problems
}

// Ordinary function effects remain outside this syntactic initialization policy.
func checkInitialization(path string, file *ast.File) []violation {
	var problems []violation
	add := func(rule, detail string) {
		problems = append(problems, violation{Path: path, Rule: rule, Detail: detail})
	}
	for _, declaration := range file.Decls {
		switch decl := declaration.(type) {
		case *ast.FuncDecl:
			switch decl.Name.Name {
			case "init":
				add("forbidden_init", "init functions are not allowed")
			case "TestMain":
				add("forbidden_test_main", "TestMain functions are not allowed")
			}
		case *ast.GenDecl:
			if decl.Tok != token.VAR {
				continue
			}
			for _, spec := range decl.Specs {
				valueSpec, ok := spec.(*ast.ValueSpec)
				if !ok {
					continue
				}
				for _, expression := range valueSpec.Values {
					ast.Inspect(expression, func(node ast.Node) bool {
						switch node.(type) {
						case *ast.CallExpr:
							add("global_initializer_call", "package variable initializer contains a call expression")
							return false
						case *ast.FuncLit:
							add("global_initializer_func_literal", "package variable initializer contains a function literal")
							return false
						}
						return true
					})
				}
			}
		}
	}
	return problems
}

func checkAcceptance(request input, allowed map[string]bool) ([]violation, []string) {
	problems := []violation{}
	tests := []string{}
	selector := request.Acceptance
	source, exists := request.Files[selector.Path]
	if !exists || !strings.HasSuffix(selector.Path, "_test.go") || strings.Contains(selector.Path, "..") {
		return []violation{{Path: selector.Path, Rule: "acceptance_file_invalid", Detail: "acceptance path must identify an existing _test.go file in files"}}, tests
	}
	file, err := parser.ParseFile(token.NewFileSet(), selector.Path, source, parser.ParseComments)
	if err != nil {
		return []violation{{Path: selector.Path, Rule: "source_parse_failed", Detail: err.Error()}}, tests
	}
	problems = append(problems, checkImports(selector.Path, file, allowed, true)...)
	problems = append(problems, checkInitialization(selector.Path, file)...)
	for _, group := range file.Comments {
		for _, comment := range group.List {
			text := comment.Text
			if strings.HasPrefix(text, "//go:") || (strings.HasPrefix(text, "//") && strings.HasPrefix(strings.TrimSpace(text[2:]), "+build")) {
				problems = append(problems, violation{Path: selector.Path, Rule: "forbidden_directive", Detail: text})
			}
		}
	}
	declarationProblems, names := acceptanceTests(selector.Path, file, selector.TestPrefix)
	return append(problems, declarationProblems...), names
}

func acceptanceTests(path string, file *ast.File, prefix string) ([]violation, []string) {
	var problems []violation
	tests := []string{}
	seen := map[string]bool{}
	testingName := testingImportName(file)
	add := func(rule, detail string) {
		problems = append(problems, violation{Path: path, Rule: rule, Detail: detail})
	}
	for _, declaration := range file.Decls {
		decl, ok := declaration.(*ast.FuncDecl)
		if !ok || !strings.HasPrefix(decl.Name.Name, prefix) {
			continue
		}
		name := decl.Name.Name
		if seen[name] {
			add("acceptance_duplicate_test", name)
			continue
		}
		seen[name] = true
		if !isGoTestName(name) {
			add("acceptance_test_name", name+" is not a Go test name")
			continue
		}
		if !isAcceptanceSignature(decl, testingName) {
			add("acceptance_test_signature", name+" must be a non-generic, receiver-free func(*testing.T) with a body")
			continue
		}
		tests = append(tests, name)
	}
	if len(tests) == 0 {
		add("acceptance_no_tests", "no valid test declarations match prefix "+prefix)
	}
	sort.Strings(tests)
	return problems, tests
}

func testingImportName(file *ast.File) string {
	name := ""
	count := 0
	for _, imp := range file.Imports {
		importPath, err := strconv.Unquote(imp.Path.Value)
		if err != nil || importPath != "testing" {
			continue
		}
		count++
		name = "testing"
		if imp.Name != nil {
			name = imp.Name.Name
		}
	}
	if count != 1 || name == "_" {
		return ""
	}
	return name
}

func isGoTestName(name string) bool {
	if !strings.HasPrefix(name, "Test") {
		return false
	}
	// Match Go's discovery rule: the rune following Test cannot be lowercase.
	for _, next := range name[len("Test"):] {
		return !unicode.IsLower(next)
	}
	return true
}

func unparen(expression ast.Expr) ast.Expr {
	for {
		paren, ok := expression.(*ast.ParenExpr)
		if !ok {
			return expression
		}
		expression = paren.X
	}
}

func isAcceptanceSignature(decl *ast.FuncDecl, testingName string) bool {
	if testingName == "" || decl.Recv != nil || decl.Body == nil || decl.Type.TypeParams.NumFields() != 0 ||
		decl.Type.Params.NumFields() != 1 || decl.Type.Results.NumFields() != 0 {
		return false
	}
	pointer, ok := unparen(decl.Type.Params.List[0].Type).(*ast.StarExpr)
	if !ok {
		return false
	}
	element := unparen(pointer.X)
	if testingName == "." {
		name, ok := element.(*ast.Ident)
		return ok && name.Name == "T" && name.Obj == nil
	}
	selector, ok := element.(*ast.SelectorExpr)
	if !ok || selector.Sel.Name != "T" {
		return false
	}
	qualifier, ok := selector.X.(*ast.Ident)
	return ok && qualifier.Name == testingName && (qualifier.Obj == nil || qualifier.Obj.Kind == ast.Pkg)
}

func run() int {
	if len(os.Args) != 2 {
		fmt.Fprintln(os.Stderr, "usage: autoship-policy <input.json>")
		return 2
	}
	file, err := os.Open(os.Args[1])
	if err != nil {
		fmt.Fprintln(os.Stderr, "input_open_failed")
		return 2
	}
	defer file.Close()
	const maxInputBytes = 8 << 20
	raw, err := io.ReadAll(io.LimitReader(file, maxInputBytes+1))
	if err != nil {
		fmt.Fprintln(os.Stderr, "input_read_failed")
		return 2
	}
	var request input
	if len(raw) > maxInputBytes || json.Unmarshal(raw, &request) != nil {
		fmt.Fprintln(os.Stderr, "input_invalid")
		return 2
	}
	validInput := request.Module != ""
	if request.Acceptance != nil {
		validInput = validInput && request.Files != nil && strings.TrimSpace(request.Acceptance.TestPrefix) != ""
	} else {
		validInput = validInput && len(request.AllowedImports) > 0 && len(request.Edits) > 0 && len(request.Edits) <= 20
	}
	if !validInput {
		fmt.Fprintln(os.Stderr, "input_invalid")
		return 2
	}
	allowed := map[string]bool{}
	for _, path := range request.AllowedImports {
		allowed[path] = true
	}
	var problems []violation
	var result map[string]any
	if request.Acceptance != nil {
		var tests []string
		problems, tests = checkAcceptance(request, allowed)
		result = map[string]any{"ok": len(problems) == 0, "violations": problems, "tests": tests}
	} else {
		for _, item := range request.Edits {
			if item.Path == "" || strings.Contains(item.Path, "..") {
				problems = append(problems, violation{Path: item.Path, Rule: "invalid_path"})
				continue
			}
			problems = append(problems, checkEdit(item, allowed)...)
		}
		result = map[string]any{"ok": len(problems) == 0, "violations": problems, "edits": len(request.Edits)}
	}
	if err := json.NewEncoder(os.Stdout).Encode(result); err != nil {
		fmt.Fprintln(os.Stderr, "output_write_failed")
		return 2
	}
	if len(problems) > 0 {
		return 1
	}
	return 0
}

func main() { os.Exit(run()) }
