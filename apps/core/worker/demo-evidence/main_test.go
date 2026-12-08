package main

import "testing"

func TestFireOutRequiresKnownContinuousState(t *testing.T) {
	active, inactive, count := true, false, 1
	observed := func(tick int, flag *bool) sample {
		return sample{Tick: tick, Through: tick, Count: &count, Patches: []patch{{Burning: flag}}}
	}
	for _, test := range []struct {
		name   string
		points []sample
		fired  bool
	}{
		{"continuous", []sample{observed(3, &active), observed(4, &active), observed(5, &inactive)}, true},
		{"gap between samples", []sample{observed(3, &active), observed(5, &inactive)}, false},
		{"unobserved patch", []sample{observed(3, &active), observed(4, nil), observed(5, &inactive)}, false},
	} {
		t.Run(test.name, func(t *testing.T) {
			track := &inferno{}
			for _, point := range test.points {
				track.observe(point)
			}
			if fired := track.FireOut != nil; fired != test.fired {
				t.Fatalf("fire-out recognized = %v, want %v", fired, test.fired)
			}
			if test.fired && (*track.FireOut != 5 || track.Samples[0].Through != 4) {
				t.Fatalf("incorrect observed interval: %+v", track.Samples)
			}
		})
	}
	track := &inferno{}
	track.observe(observed(3, &active))
	track.pvsGap = true
	track.observe(observed(4, &inactive))
	if track.FireOut != nil || track.Samples[1].Continuous {
		t.Fatal("leaving the PVS must interrupt continuity even across adjacent ticks")
	}
}
