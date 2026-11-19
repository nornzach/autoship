package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"testing"
)

type policyReply struct {
	OK         bool        `json:"ok"`
	Violations []violation `json:"violations"`
	Tests      []string    `json:"tests"`
	Edits      int         `json:"edits"`
}

func runPolicyRaw(t *testing.T, raw []byte) (int, policyReply) {
	t.Helper()
	dir := t.TempDir()
	inputPath := filepath.Join(dir, "input.json")
	if err := os.WriteFile(inputPath, raw, 0600); err != nil {
		t.Fatal(err)
	}
	outputPath := filepath.Join(dir, "output.json")
	output, err := os.Create(outputPath)
	if err != nil {
		t.Fatal(err)
	}
	defer output.Close()
	previousArgs, previousStdout := os.Args, os.Stdout
	defer func() { os.Args, os.Stdout = previousArgs, previousStdout }()
	os.Args = []string{"autoship-policy", inputPath}
	os.Stdout = output
	code := run()
	os.Args, os.Stdout = previousArgs, previousStdout
	if err := output.Close(); err != nil {
		t.Fatal(err)
	}
	encoded, err := os.ReadFile(outputPath)
	if err != nil {
		t.Fatal(err)
	}
	var reply policyReply
	if len(encoded) > 0 {
		if err := json.Unmarshal(encoded, &reply); err != nil {
			t.Fatalf("invalid policy output %q: %v", encoded, err)
		}
	}
	return code, reply
}

func runPolicyRequest(t *testing.T, request map[string]any) (int, policyReply) {
	t.Helper()
	raw, err := json.Marshal(request)
	if err != nil {
		t.Fatal(err)
	}
	return runPolicyRaw(t, raw)
}

const acceptancePath = "calc/acceptance_test.go"
const validAcceptance = `package calc
import "testing"
func TestAcceptanceValue(t *testing.T) { t.Log("assertion belongs here") }
`

func acceptanceRequest(files map[string]string) map[string]any {
	return map[string]any{
		"module":         "llmcalc",
		"allowedImports": []string{"strings", "llmcalc/calc"},
		"files":          files,
		"acceptance": map[string]string{
			"path":       acceptancePath,
			"testPrefix": "TestAcceptance",
		},
	}
}

func requirePolicyViolation(t *testing.T, code int, reply policyReply, path, rule string) {
	t.Helper()
	if code != 1 || reply.OK {
		t.Fatalf("expected policy rejection, got exit=%d reply=%+v", code, reply)
	}
	if reply.Tests == nil || reply.Violations == nil {
		t.Fatalf("acceptance output must contain arrays, got %+v", reply)
	}
	for _, problem := range reply.Violations {
		if problem.Path == path && problem.Rule == rule && problem.Detail != "" {
			return
		}
	}
	t.Fatalf("missing %s at %s: %+v", rule, path, reply)
}

func TestAcceptanceExtractsRealSortedTests(t *testing.T) {
	source := `package calc
import check "testing"
// func TestAcceptanceFake(t *check.T) {}
/* func TestAcceptanceAlsoFake(t *check.T) {} */
var message = "func TestAcceptanceString(t *check.T) {}"
func TestAcceptanceZeta(t *check.T) { t.Log(message) }
func helper() { panic("ordinary function bodies are not evaluated") }
func TestOther(t *check.T) {}
func TestAcceptanceAlpha(*check.T) {}
`
	request := acceptanceRequest(map[string]string{
		acceptancePath: source,
		"calc/calc.go": baseline,
		"README.txt":   "not Go source",
	})
	// Acceptance mode must not accidentally keep applying the legacy edits path.
	request["edits"] = []edit{{Path: "bad.go", Before: "invalid", After: "invalid"}}
	code, reply := runPolicyRequest(t, request)
	if code != 0 || !reply.OK || reply.Violations == nil || len(reply.Violations) != 0 ||
		!reflect.DeepEqual(reply.Tests, []string{"TestAcceptanceAlpha", "TestAcceptanceZeta"}) {
		t.Fatalf("unexpected acceptance result: exit=%d reply=%+v", code, reply)
	}
}

func TestAcceptanceRejectsZeroRealTests(t *testing.T) {
	for name, source := range map[string]string{
		"comments only": `package calc
// func TestAcceptanceFake(t *testing.T) {}
/* func TestAcceptanceFakeAgain(t *testing.T) {} */
`,
		"different prefix": `package calc
import "testing"
func TestSomethingElse(t *testing.T) {}
`,
	} {
		t.Run(name, func(t *testing.T) {
			code, reply := runPolicyRequest(t, acceptanceRequest(map[string]string{acceptancePath: source}))
			requirePolicyViolation(t, code, reply, acceptancePath, "acceptance_no_tests")
		})
	}
}

func TestAcceptanceChecksTestingImportAndSignature(t *testing.T) {
	cases := []struct {
		name    string
		source  string
		allowed bool
	}{
		{"default import", validAcceptance, true},
		{"alias", "package calc\nimport verify \"testing\"\nfunc TestAcceptanceValue(t *verify.T) {}", true},
		{"dot import", "package calc\nimport . \"testing\"\nfunc TestAcceptanceValue(t *T) {}", true},
		{"parenthesized type", "package calc\nimport \"testing\"\nfunc TestAcceptanceValue(t (*testing.T)) {}", true},
		{"receiver", "package calc\nimport \"testing\"\ntype suite struct{}\nfunc (suite) TestAcceptanceValue(t *testing.T) {}", false},
		{"type parameters", "package calc\nimport \"testing\"\nfunc TestAcceptanceValue[P any](t *testing.T) {}", false},
		{"no parameters", "package calc\nfunc TestAcceptanceValue() {}", false},
		{"value parameter", "package calc\nimport \"testing\"\nfunc TestAcceptanceValue(t testing.T) {}", false},
		{"wrong testing type", "package calc\nimport \"testing\"\nfunc TestAcceptanceValue(t *testing.B) {}", false},
		{"multiple parameters", "package calc\nimport \"testing\"\nfunc TestAcceptanceValue(t, other *testing.T) {}", false},
		{"variadic", "package calc\nimport \"testing\"\nfunc TestAcceptanceValue(t ...*testing.T) {}", false},
		{"result", "package calc\nimport \"testing\"\nfunc TestAcceptanceValue(t *testing.T) int { return 0 }", false},
		{"missing body", "package calc\nimport \"testing\"\nfunc TestAcceptanceValue(t *testing.T)", false},
		{"wrong package named testing", "package calc\nimport testing \"strings\"\nfunc TestAcceptanceValue(t *testing.T) {}", false},
		{"wrong alias", "package calc\nimport check \"testing\"\nfunc TestAcceptanceValue(t *testing.T) {}", false},
		{"blank import", "package calc\nimport _ \"testing\"\nfunc TestAcceptanceValue(t *testing.T) {}", false},
		{"shadowed dot import", "package calc\nimport . \"testing\"\ntype T struct{}\nfunc TestAcceptanceValue(t *T) {}", false},
	}
	for _, item := range cases {
		t.Run(item.name, func(t *testing.T) {
			code, reply := runPolicyRequest(t, acceptanceRequest(map[string]string{acceptancePath: item.source}))
			if item.allowed {
				if code != 0 || !reply.OK || !reflect.DeepEqual(reply.Tests, []string{"TestAcceptanceValue"}) {
					t.Fatalf("expected valid signature: exit=%d reply=%+v", code, reply)
				}
			} else {
				requirePolicyViolation(t, code, reply, acceptancePath, "acceptance_test_signature")
			}
		})
	}
}

func TestAcceptanceRejectsDuplicateAndNonTestNames(t *testing.T) {
	code, reply := runPolicyRequest(t, acceptanceRequest(map[string]string{
		acceptancePath: validAcceptance + "\nfunc TestAcceptanceValue(t *testing.T) {}\n",
	}))
	requirePolicyViolation(t, code, reply, acceptancePath, "acceptance_duplicate_test")

	request := acceptanceRequest(map[string]string{
		acceptancePath: "package calc\nimport \"testing\"\nfunc Testacceptance(t *testing.T) {}\n",
	})
	request["acceptance"] = map[string]string{"path": acceptancePath, "testPrefix": "Test"}
	code, reply = runPolicyRequest(t, request)
	requirePolicyViolation(t, code, reply, acceptancePath, "acceptance_test_name")
}

func TestAcceptanceRequiresExistingTestFile(t *testing.T) {
	for _, path := range []string{"calc/missing_test.go", "calc/calc.go", ""} {
		t.Run(path, func(t *testing.T) {
			request := acceptanceRequest(map[string]string{acceptancePath: validAcceptance, "calc/calc.go": baseline})
			request["acceptance"] = map[string]string{"path": path, "testPrefix": "TestAcceptance"}
			code, reply := runPolicyRequest(t, request)
			requirePolicyViolation(t, code, reply, path, "acceptance_file_invalid")
		})
	}
}

func TestAcceptanceChecksGeneratedTestCapabilities(t *testing.T) {
	for _, item := range []struct{ source, rule string }{
		{validAcceptance + "\nimport \"os/exec\"", "source_parse_failed"},
		{"package calc\nimport u \"unsafe\"", "forbidden_import"},
		{"package calc\nimport \"os/exec\"", "import_not_allowed"},
		{validAcceptance + "\nfunc init() {}", "forbidden_init"},
		{validAcceptance + "\nfunc TestMain(m *testing.M) {}", "forbidden_test_main"},
		{validAcceptance + "\nvar value = work()\nfunc work() int { return 0 }", "global_initializer_call"},
		{validAcceptance + "\nvar callback = func() {}", "global_initializer_func_literal"},
		{"//go:build ignored\n\n" + validAcceptance, "forbidden_directive"},
	} {
		t.Run(item.rule, func(t *testing.T) {
			code, reply := runPolicyRequest(t, acceptanceRequest(map[string]string{acceptancePath: item.source}))
			requirePolicyViolation(t, code, reply, acceptancePath, item.rule)
		})
	}
}

func TestAcceptanceRetainsImmutableRepositoryBuildFeatures(t *testing.T) {
	code, reply := runPolicyRequest(t, acceptanceRequest(map[string]string{
		acceptancePath:            validAcceptance,
		"main.go":                 "package main\nimport \"embed\"\n//go:embed web data\nvar assets embed.FS\n",
		"scripts/collect/main.go": "package main\nimport \"regexp\"\nvar pattern = regexp.MustCompile(\"model\")\nfunc main() {}\n",
	}))
	if code != 0 || !reply.OK {
		t.Fatalf("unchanged repository sources must remain buildable: exit=%d reply=%+v", code, reply)
	}
}

func TestAcceptanceAllowsNonCallingInitializersAndOrdinaryBodies(t *testing.T) {
	source := `package calc
import "strings"
const size = 2
var number int
var values = [size]int{1, 2}
var nested = map[string][]int{"values": {1 + 2, -3}}
var pointer = &values
var alias = work
func work() string { return strings.TrimSpace(" example ") }
func ordinary() {
	local := func() { panic("ordinary body is outside this syntactic restriction") }
	local()
}
`
	code, reply := runPolicyRequest(t, acceptanceRequest(map[string]string{
		acceptancePath: validAcceptance,
		"calc/calc.go": source,
	}))
	if code != 0 || !reply.OK {
		t.Fatalf("expected syntactically allowed source: exit=%d reply=%+v", code, reply)
	}
}

func TestAcceptanceDoesNotClaimExecutionOrAuthenticOutput(t *testing.T) {
	// AST discovery cannot authenticate output from the test process.
	request := acceptanceRequest(map[string]string{acceptancePath: `package calc
import (
	"fmt"
	"testing"
)
func TestAcceptanceValue(t *testing.T) {
	fmt.Println("a process can write arbitrary output")
	t.Skip("runtime must reject this as successful acceptance")
}
`})
	request["allowedImports"] = []string{"fmt"}
	code, reply := runPolicyRequest(t, request)
	if code != 0 || !reply.OK || !reflect.DeepEqual(reply.Tests, []string{"TestAcceptanceValue"}) {
		t.Fatalf("expected discovery only: exit=%d reply=%+v", code, reply)
	}
}

func TestLegacyEditModeRejectsInitializationHooks(t *testing.T) {
	for _, item := range []struct {
		declaration string
		rule        string
	}{
		{"func init() {}", "forbidden_init"},
		{"func TestMain() {}", "forbidden_test_main"},
		{"var value = Trim(\" x \")", "global_initializer_call"},
		{"var alias = Trim\nvar value = alias(\" x \")", "global_initializer_call"},
		{"var callback = func() {}", "global_initializer_func_literal"},
	} {
		t.Run(item.rule+item.declaration, func(t *testing.T) {
			after := baseline + "\n" + item.declaration
			for _, before := range []string{baseline, after} {
				problems := checkEdit(edit{Path: "calc/calc.go", Before: before, After: after}, allowed())
				if len(problems) != 1 || problems[0].Rule != item.rule {
					t.Fatalf("expected %s even when already in baseline, got %+v", item.rule, problems)
				}
			}
		})
	}
}

func TestLegacyJSONModeRemainsAvailable(t *testing.T) {
	code, reply := runPolicyRequest(t, map[string]any{
		"module":         "llmcalc",
		"allowedImports": []string{"strings"},
		"edits":          []edit{{Path: "calc/calc.go", Before: baseline, After: baseline}},
		"files":          map[string]string{acceptancePath: "invalid and ignored without acceptance"},
	})
	if code != 0 || !reply.OK || reply.Edits != 1 {
		t.Fatalf("legacy mode changed: exit=%d reply=%+v", code, reply)
	}
}

func TestAcceptanceBadInputIsNotAPolicyRejection(t *testing.T) {
	request := acceptanceRequest(map[string]string{acceptancePath: validAcceptance})
	request["acceptance"] = map[string]string{"path": acceptancePath, "testPrefix": ""}
	if code, _ := runPolicyRequest(t, request); code != 2 {
		t.Fatalf("empty prefix: expected input error, got %d", code)
	}
	request = acceptanceRequest(nil)
	if code, _ := runPolicyRequest(t, request); code != 2 {
		t.Fatalf("missing snapshot: expected input error, got %d", code)
	}
	if code, _ := runPolicyRaw(t, []byte(`{"acceptance":`)); code != 2 {
		t.Fatalf("bad JSON: expected input error, got %d", code)
	}
}
