package main

import (
	"encoding/json"
	"testing"
)

// The 2D replay and the recorder read these rows by position: new values go at the end.
func TestReplayRowsKeepTheirOrder(t *testing.T) {
	r := Replay{Damage: [][5]int{{640, 1, 27, 1, -1}}, Frames: [][2]any{{640, []any{frameRow{1, 2, 90, 100, 3, 4, -5.5}, nil}}}}
	b, err := json.Marshal(r)
	if err != nil {
		t.Fatal(err)
	}
	var got struct {
		Frames [][2]json.RawMessage `json:"frames"`
		Damage json.RawMessage      `json:"damage"`
	}
	if err := json.Unmarshal(b, &got); err != nil {
		t.Fatal(err)
	}
	if s := string(got.Frames[0][1]); s != "[[1,2,90,100,3,4,-5.5],null]" {
		t.Errorf("frame row %s", s)
	}
	if s := string(got.Damage); s != "[[640,1,27,1,-1]]" {
		t.Errorf("damage row %s", s)
	}
}
