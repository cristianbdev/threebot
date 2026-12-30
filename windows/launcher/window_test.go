package main

import "testing"

func TestInitialRectFollowsScaleAndFitsTheScreen(t *testing.T) {
	for _, c := range []struct {
		name string
		work rect
		dpi  int32
		want rect
	}{
		{"1080p at 100%", rect{0, 0, 1920, 1032}, 96, rect{280, 66, 1640, 966}},
		{"4K at 150%", rect{0, 0, 3840, 2088}, 144, rect{900, 369, 2940, 1719}},
		{"1080p at 150%, too small for the full size", rect{0, 0, 1920, 1008}, 144, rect{0, 0, 1920, 1008}},
		{"a monitor left of the main one", rect{-2560, 40, 0, 1440}, 96, rect{-1960, 290, -600, 1190}},
	} {
		if got := initialRect(c.work, c.dpi); got != c.want {
			t.Errorf("%s: got %v, want %v", c.name, got, c.want)
		}
	}
}
