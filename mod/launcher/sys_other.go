//go:build !windows

package main

import (
	"fmt"
	"os"
	"os/exec"
	"runtime"
	"strings"
	"syscall"
)

func hiddenCmd(name string, args ...string) *exec.Cmd { return exec.Command(name, args...) }

func detach(c *exec.Cmd) {
	c.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	c.Stdin, c.Stdout, c.Stderr = nil, nil, nil
}

func messageBox(title, text string) {
	fmt.Fprintf(os.Stderr, "%s: %s\n", title, text)
	if runtime.GOOS == "darwin" && os.Getenv("LUMEN_NO_DIALOG") == "" {
		q := func(s string) string { return strings.ReplaceAll(strings.ReplaceAll(s, `\`, `\\`), `"`, `\"`) }
		exec.Command("osascript", "-e", fmt.Sprintf(`display dialog "%s" with title "%s" buttons {"OK"} default button "OK"`, q(text), q(title))).Run()
	}
}
