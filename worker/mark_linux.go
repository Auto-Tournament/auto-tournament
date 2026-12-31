package main

import (
	"fmt"
	"os"
	"os/exec"

	"golang.org/x/sys/unix"
)

// markInput is ffmpeg's input for the corner watermark: "Played on Auto
// Tournament" on every video, always. It is drawn by playedOnPNG and handed
// over in memory (attachMark), so no picture on disk decides what a clip says.
func markInput() []string {
	return []string{"-f", "image2", "-pattern_type", "none", "-loop", "1", "-framerate", fmt.Sprint(outputFPS), "-i", "/proc/self/fd/3"}
}

// attachMark gives cmd the watermark markInput reads: the first extra file is
// descriptor 3 in the child. Close the file once cmd has started or failed.
func attachMark(cmd *exec.Cmd) (*os.File, error) {
	mark, err := playedOnPNG()
	if err != nil {
		return nil, err
	}
	fd, err := unix.MemfdCreate("watermark", unix.MFD_CLOEXEC)
	if err != nil {
		return nil, fmt.Errorf("watermark: %w", err)
	}
	f := os.NewFile(uintptr(fd), "watermark")
	if _, err := f.Write(mark); err != nil {
		f.Close()
		return nil, fmt.Errorf("watermark: %w", err)
	}
	cmd.ExtraFiles = []*os.File{f}
	return f, nil
}
