package main

import (
	"sync/atomic"
	"testing"
	"time"
)

func TestFilePlaybackBufferV12(t *testing.T) {
	s := newTestPacer()
	s.fileBuffer = 3 * time.Second

	t0 := time.Unix(1000000, 0)

	got := record(s,
		frames("audio", t0, 0, 10*time.Second),
		frames("video", t0, 0, 10*time.Second),
	)

	want := 3050 * time.Millisecond

	for kind, idx := range map[string]int{
		"audio": 250,
		"video": 150,
	} {
		if h := hold(s, kind, got[kind][idx]); !near(h, want) {
			t.Errorf("%s hold=%v want=%v", kind, h, want)
		}
	}

	t.Log("PASS: additional file buffer")
}

func TestFilePlaybackSenderReportsV12(t *testing.T) {
	s := newTestPacer()
	s.fileBuffer = 3 * time.Second

	t0 := time.Unix(1000000, 0)

	record(s,
		frames("audio", t0, 0, 10*time.Second),
		frames("video", t0, 0, 10*time.Second),
	)

	now := t0.Add(9 * time.Second)

	vts, vok := s.senderReportRTPTime("video", now)
	ats, aok := s.senderReportRTPTime("audio", now)

	if !vok || !aok {
		t.Fatal("missing sender reports")
	}

	videoMedia := time.Duration(vts-uint32(testVideoRTP)) *
		time.Second / 90000

	audioMedia := time.Duration(ats-uint32(testAudioRTP)) *
		time.Second / 48000

	if !near(videoMedia, audioMedia) {
		t.Fatalf("AV mismatch: video=%v audio=%v",
			videoMedia, audioMedia)
	}

	if !near(audioMedia, 5950*time.Millisecond) {
		t.Fatalf("incorrect playback clock: %v", audioMedia)
	}

	t.Log("PASS: synchronized sender reports")
}

func TestFilePlaybackOldGenerationV12(t *testing.T) {
	s := newTestPacer()
	s.fileBuffer = 3 * time.Second

	atomic.StoreUint64(&s.ffmpegGen, 2)

	q := queuedPacket{
		generation: 1,
		arrived:    time.Now(),
		clock:      time.Now().Add(10 * time.Second),
	}

	done := make(chan struct{})

	go func() {
		s.waitToSend("video", q)
		close(done)
	}()

	select {
	case <-done:
		t.Log("PASS: old generation cancelled")
	case <-time.After(500 * time.Millisecond):
		t.Fatal("old generation still waiting")
	}
}
