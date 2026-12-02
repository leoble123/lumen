package main

import (
	"testing"
	"time"
)

func TestParseEtime(t *testing.T) {
	for in, want := range map[string]time.Duration{"00:42": 42 * time.Second, "01:02:03": time.Hour + 2*time.Minute + 3*time.Second, "2-00:00:01": 48*time.Hour + time.Second} {
		if got, ok := parseEtime(in); !ok || got != want {
			t.Errorf("%s: got %v", in, got)
		}
	}
}

func TestCompareVersions(t *testing.T) {
	if compareVersions("2.0.10", "2.0.9") != 1 || compareVersions("2.0.0", "2.0.0") != 0 || compareVersions("1.9", "2.0.0") != -1 {
		t.Fatal("version order")
	}
}
