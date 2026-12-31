package main

import (
	"os"
	"testing"

	"github.com/markus-wa/demoinfocs-golang/v5/pkg/demoinfocs/common"
	st "github.com/markus-wa/demoinfocs-golang/v5/pkg/demoinfocs/sendtables"
)

// controller is a player controller that knows only its name.
type controller struct {
	st.Entity
	name string
}

func (c controller) PropertyValue(prop string) (st.PropertyValue, bool) {
	if prop != "m_iszPlayerName" {
		return st.PropertyValue{}, false
	}
	return st.PropertyValue{Any: c.name}, true
}

// The server can rename a player: CS2 follows them by the controller's name,
// not by the Steam name in the demo's user info.
func TestControllerNameIsNotTheSteamName(t *testing.T) {
	if got := controllerName(&common.Player{Name: "steam name", Entity: controller{name: "Roster Name"}}); got != "Roster Name" {
		t.Fatalf("renamed by the server: got %q", got)
	}
	if got := controllerName(&common.Player{Name: "steam name", Entity: controller{}}); got != "steam name" {
		t.Fatalf("a controller without a name yet: got %q", got)
	}
	if got := controllerName(&common.Player{Name: "steam name"}); got != "steam name" {
		t.Fatalf("no controller: got %q", got)
	}
}

// A player renamed during the map is followed by the name they had then.
func TestNameAtTheClipsTick(t *testing.T) {
	var names []nameFrom
	for _, n := range []nameFrom{{100, "steam name"}, {116, "steam name"}, {132, ""}, {148, "Roster Name"}, {164, "Roster Name"}} {
		names = withName(names, n.tick, n.name)
	}
	if len(names) != 2 {
		t.Fatalf("a name kept is not a new one: %v", names)
	}
	r := &Replay{names: map[string][]nameFrom{"a": names}}
	for tick, want := range map[int]string{50: "steam name", 147: "steam name", 148: "Roster Name", 9000: "Roster Name"} {
		if got := r.NameAt("a", tick); got != want {
			t.Errorf("at %d: got %q, want %q", tick, got, want)
		}
	}
	if got := r.NameAt("b", 148); got != "" {
		t.Errorf("a player not in the replay: got %q", got)
	}
	if got := (*Replay)(nil).NameAt("a", 148); got != "" {
		t.Errorf("no replay: got %q", got)
	}
}

// analyzeBenchDemo analyzes the demo the recorder ships for its benchmark.
func analyzeBenchDemo(t *testing.T) (*Analysis, *Replay) {
	t.Helper()
	f, err := os.Open("assets/benchmark/bench.dem")
	if err != nil {
		t.Skip("no benchmark demo in this checkout")
	}
	defer f.Close()
	a, rp, err := Analyze(f, "", nil)
	if err != nil {
		t.Fatal(err)
	}
	return a, rp
}

// The analyzer reads each killer's controller name from a real demo.
func TestAnalyzeKeepsTheNames(t *testing.T) {
	a, rp := analyzeBenchDemo(t)
	seen := 0
	for _, k := range a.Kills {
		if k.Attacker == nil {
			continue
		}
		seen++
		if rp.NameAt(*k.Attacker, k.Tick) == "" {
			t.Fatalf("no name for the killer at tick %d", k.Tick)
		}
	}
	if seen == 0 {
		t.Fatal("no kills by players in the demo")
	}
}

// A name can't end its console argument or start a command of its own.
func TestConsoleName(t *testing.T) {
	for name, want := range map[string]string{
		"Ada; quit":        "Ada; quit", // safe inside the quotes
		`A"d"a`:            "Ada",
		"Ada\nquit\r\x00":  "Adaquit",
		"Ådä 你好 [team] //": "Ådä 你好 [team] //",
	} {
		if got := consoleName(name); got != want {
			t.Errorf("%q: got %q, want %q", name, got, want)
		}
	}
}

// The follow check reads where the demo has the player near a tick.
func TestReplayPositionAt(t *testing.T) {
	r := &Replay{
		Step:    16,
		Players: []ReplayPlayer{{ID: "a"}, {ID: "b"}},
		Frames: [][2]any{
			{100, []any{[6]float64{10, 20, 0, 100, 2, 30}, nil}},
			{116, []any{[6]float64{11, 21, 0, 100, 2, 31}, []any{5.0, 6.0, 0.0, 100.0, 3.0, 7.0}}},
		},
	}
	if p, ok := r.PositionAt("a", 120); !ok || p != [3]float64{11, 21, 31} {
		t.Fatalf("a at 120 = %v %v", p, ok)
	}
	if p, ok := r.PositionAt("b", 116); !ok || p != [3]float64{5, 6, 7} {
		t.Fatalf("b at 116 (decoded JSON) = %v %v", p, ok)
	}
	if _, ok := r.PositionAt("b", 100); ok {
		t.Fatal("b has no frame at 100 (not spawned)")
	}
	if _, ok := r.PositionAt("a", 50); ok {
		t.Fatal("no frame before 50")
	}
	if _, ok := r.PositionAt("a", 400); ok {
		t.Fatal("frame too old for 400")
	}
	if _, ok := r.PositionAt("c", 116); ok {
		t.Fatal("unknown player")
	}
	var nilReplay *Replay
	if _, ok := nilReplay.PositionAt("a", 116); ok {
		t.Fatal("nil replay")
	}
}
