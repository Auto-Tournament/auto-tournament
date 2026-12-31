package main

import (
	"bytes"
	"image"
	"image/color"
	"image/png"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

// The watermark is ours on every frame, whatever a file beside the videos says.
func TestMarkComesFromMemory(t *testing.T) {
	if _, err := exec.LookPath("ffmpeg"); err != nil {
		t.Skip("no ffmpeg")
	}
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "at-watermark.png"), []byte("someone else's"), 0o644); err != nil {
		t.Fatal(err)
	}
	mark, err := playedOnPNG()
	if err != nil {
		t.Fatal(err)
	}
	want, err := png.Decode(bytes.NewReader(mark))
	if err != nil {
		t.Fatal(err)
	}
	args := append([]string{"-y", "-hide_banner", "-loglevel", "error"}, markInput()...)
	cmd := exec.Command("ffmpeg", append(args, "-frames:v", "3", filepath.Join(dir, "f%d.png"))...)
	cmd.Dir = dir
	f, err := attachMark(cmd)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	if b, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("%v: %s", err, b)
	}
	// The third frame: the one picture is read again for each.
	b, err := os.ReadFile(filepath.Join(dir, "f3.png"))
	if err != nil {
		t.Fatal(err)
	}
	got, err := png.Decode(bytes.NewReader(b))
	if err != nil {
		t.Fatal(err)
	}
	if got.Bounds() != want.Bounds() {
		t.Fatalf("size %v, want %v", got.Bounds(), want.Bounds())
	}
	at := func(m image.Image, x, y int) color.NRGBA { return color.NRGBAModel.Convert(m.At(x, y)).(color.NRGBA) }
	for y := range want.Bounds().Dy() {
		for x := range want.Bounds().Dx() {
			if at(got, x, y) != at(want, x, y) {
				t.Fatalf("pixel %d,%d: %v, want %v", x, y, at(got, x, y), at(want, x, y))
			}
		}
	}
}
