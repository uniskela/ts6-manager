package main

import (
	"bytes"
	"context"
	"encoding/binary"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/pion/rtp"
)

// Exercise actual FFmpeg requests, including HTTPS CONNECT through the proxy.
// Argument-string tests cannot detect connection reuse or demuxer rejection.
func TestFFmpegHTTPConnections(t *testing.T) {
	if os.Getenv("SIDECAR_FFMPEG_IT") != "1" {
		t.Skip("set SIDECAR_FFMPEG_IT=1 to run against a real ffmpeg")
	}
	t.Setenv("FFMPEG_EXTRA_OUTPUT_ARGS", "")
	t.Setenv("FFMPEG_EXTRA_INPUT_ARGS", `-headers "X-Review: IPTV\r\nConnection: keep-alive\r\n"`)
	dir := t.TempDir()
	gen := exec.Command(getFfmpegPath(), "-hide_banner", "-v", "error",
		"-f", "lavfi", "-i", "testsrc2=s=160x90:r=10:d=4",
		"-c:v", "mpeg2video", "-g", "10", "-f", "hls", "-hls_time", "1", "-hls_list_size", "0",
		filepath.Join(dir, "index.m3u8"))
	if out, err := gen.CombinedOutput(); err != nil {
		t.Fatalf("generate HLS: %v %s", err, out)
	}
	gen = exec.Command(getFfmpegPath(), "-hide_banner", "-v", "error",
		"-i", filepath.Join(dir, "index0.ts"), "-c:v", "mpeg4", filepath.Join(dir, "clip.mp4"))
	if out, err := gen.CombinedOutput(); err != nil {
		t.Fatalf("generate MP4: %v %s", err, out)
	}
	playlist, err := os.ReadFile(filepath.Join(dir, "index.m3u8"))
	if err != nil {
		t.Fatal(err)
	}

	for _, tls := range []bool{false, true} {
		t.Run(fmt.Sprintf("TLS=%v", tls), func(t *testing.T) {
			var mu sync.Mutex
			var connections map[string]int
			var segments map[string]bool
			var kept int
			var origins [2]*countingServer
			files := http.FileServer(http.Dir(dir))
			for i := range origins {
				origins[i] = startServerOn(t, allowedTestIP, tls, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					if r.Header.Get("X-Review") != "IPTV" {
						http.Error(w, "missing custom header", http.StatusForbidden)
						return
					}
					mu.Lock()
					connections[fmt.Sprintf("%d/%s", i, r.RemoteAddr)]++
					if strings.HasSuffix(r.URL.Path, ".ts") {
						segments[r.URL.Path] = true
					}
					if !r.Close {
						kept++
					}
					mu.Unlock()
					switch r.URL.Path {
					case "/redirect":
						http.Redirect(w, r, origins[0].URL+"/get.php", http.StatusFound)
					case "/index.m3u8", "/get.php":
						body := string(playlist)
						for n := 0; n < 4; n++ {
							segment := fmt.Sprintf("index%d.ts", n)
							body = strings.ReplaceAll(body, segment, origins[n%2].URL+"/"+segment)
						}
						w.Header().Set("Content-Type", "application/vnd.apple.mpegurl")
						fmt.Fprint(w, body)
					default:
						files.ServeHTTP(w, r)
					}
				}))
			}
			for _, tc := range []struct {
				path, persistence, sourceMode string
				direct                        bool
			}{
				{"index.m3u8", "auto", modeLive, false},
				{"get.php", "auto", modeLive, false},
				{"redirect", "auto", modeVOD, false},
				{"get.php", "0", modeLive, false},
				{"index0.ts", "0", modeLive, false},
				{"clip.mp4", "0", modeVOD, false},
				{"get.php", "1", modeLive, false},
				{"get.php", "auto", modeLive, true},
			} {
				t.Run(fmt.Sprintf("%s/%s/direct=%v", tc.path, tc.persistence, tc.direct), func(t *testing.T) {
					t.Setenv("FFMPEG_HTTP_PERSISTENT", tc.persistence)
					mu.Lock()
					connections, kept = map[string]int{}, 0
					segments = map[string]bool{}
					mu.Unlock()
					proxy := startTestProxy(t, testPolicy(allowedTestIP))
					s := NewSidecar()
					if !tc.direct {
						s.egress = proxy
					}
					spec, _ := lookupEncoder("vp8")
					args := s.buildFFmpegArgs(SourceRequest{Source: origins[0].URL + "/" + tc.path, Mode: tc.sourceMode, Volume: 100}, spec, false)
					// Keep production input options, but skip real-time pacing and RTP.
					for n, arg := range args {
						if arg == "-i" {
							args = append(args[:n+2], "-map", "0:v:0", "-f", "null", "-")
							break
						}
					}
					unpaced := args[:0]
					for _, arg := range args {
						if arg != "-re" {
							unpaced = append(unpaced, arg)
						}
					}
					args = unpaced
					ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
					defer cancel()
					cmd := exec.CommandContext(ctx, getFfmpegPath(), args...)
					cmd.Env = egressCommandEnv()
					if out, err := cmd.CombinedOutput(); err != nil {
						t.Fatalf("playback failed: %v %s", err, out)
					}
					mu.Lock()
					defer mu.Unlock()
					if len(connections) == 0 {
						t.Fatal("origin was not reached")
					}
					if tc.path != "index0.ts" && tc.path != "clip.mp4" && len(segments) != 4 {
						t.Fatalf("read %d of 4 HLS segments", len(segments))
					}
					if tc.persistence == "1" {
						if kept == 0 {
							t.Fatal("persistence override did not restore keep-alive")
						}
						return
					}
					if kept != 0 {
						t.Fatalf("%d requests still used keep-alive", kept)
					}
					for conn, requests := range connections {
						if requests != 1 {
							t.Errorf("connection %s reused for %d requests", conn, requests)
						}
					}
				})
			}
			t.Run("probe", func(t *testing.T) {
				t.Setenv("FFMPEG_HTTP_PERSISTENT", "auto")
				mu.Lock()
				connections, kept = map[string]int{}, 0
				segments = map[string]bool{}
				mu.Unlock()
				if _, err := probeRemoteSource(context.Background(), origins[0].URL+"/get.php", testPolicy(allowedTestIP)); err != nil {
					t.Fatal(err)
				}
				mu.Lock()
				defer mu.Unlock()
				if len(connections) == 0 || kept != 0 {
					t.Fatalf("probe connections=%d keep-alive requests=%d", len(connections), kept)
				}
			})
		})
	}
}

// TestFFmpegRTPKeyframeGate encodes a short test pattern with each software
// encoder and checks the RTP output opens the viewer keyframe gate. It needs
// a real ffmpeg, so it only runs with SIDECAR_FFMPEG_IT=1.
func TestFFmpegRTPKeyframeGate(t *testing.T) {
	if os.Getenv("SIDECAR_FFMPEG_IT") != "1" {
		t.Skip("set SIDECAR_FFMPEG_IT=1 to run against a real ffmpeg")
	}
	if _, err := exec.LookPath(getFfmpegPath()); err != nil {
		t.Skip("ffmpeg not found")
	}

	for _, id := range []string{"vp8", "vp9", "h264"} {
		t.Run(id, func(t *testing.T) {
			spec, _ := lookupEncoder(id)
			conn, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
			if err != nil {
				t.Fatal(err)
			}
			defer conn.Close()

			s := NewSidecar()
			s.videoPort = conn.LocalAddr().(*net.UDPAddr).Port
			args := s.buildFFmpegArgs(SourceRequest{Width: 640, Height: 360, Framerate: 30, Bitrate: "800k", Volume: 100}, spec, false)
			// Replace the black idle input with a moving pattern for a few seconds.
			joined := strings.Join(args, "\x00")
			joined = strings.Replace(joined, "color=c=black:s=640x360:r=1", "testsrc2=s=640x360:r=30:d=3", 1)
			args = strings.Split(joined, "\x00")

			ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
			defer cancel()
			cmd := exec.CommandContext(ctx, getFfmpegPath(), append([]string{"-hide_banner", "-v", "error"}, args...)...)
			out := &tailBuffer{}
			cmd.Stderr = out
			if err := cmd.Start(); err != nil {
				t.Fatal(err)
			}
			defer func() { _ = cmd.Process.Kill(); _ = cmd.Wait() }()

			buf := make([]byte, 1500)
			packets, keyStarts := 0, 0
			_ = conn.SetReadDeadline(time.Now().Add(15 * time.Second))
			for packets < 200 {
				n, err := conn.Read(buf)
				if err != nil {
					break
				}
				var pkt rtp.Packet
				if pkt.Unmarshal(buf[:n]) != nil {
					continue
				}
				packets++
				if isKeyframeStart(spec.Codec, pkt.Payload) {
					keyStarts++
				}
			}
			if packets == 0 {
				t.Fatalf("no RTP packets; ffmpeg said: %s", out.summary())
			}
			if keyStarts == 0 {
				t.Fatalf("%d packets but no key frame start detected", packets)
			}
			t.Logf("%s: %d packets, %d key frame starts", id, packets, keyStarts)
		})
	}
}

// TestFFmpegH264RepeatsParameterSets checks, on libx264's actual RTP output,
// that every IDR frame comes with its own SPS and PPS. A viewer joining late
// starts at whichever IDR is next, so the first one having them is not enough.
// The hardware H.264 encoders need their GPU and are not covered here.
func TestFFmpegH264RepeatsParameterSets(t *testing.T) {
	if os.Getenv("SIDECAR_FFMPEG_IT") != "1" {
		t.Skip("set SIDECAR_FFMPEG_IT=1 to run against a real ffmpeg")
	}
	if _, err := exec.LookPath(getFfmpegPath()); err != nil {
		t.Skip("ffmpeg not found")
	}
	t.Setenv("VIDEO_GOP", "15")
	spec, _ := lookupEncoder("h264")
	conn, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	_ = conn.SetReadBuffer(4 * 1024 * 1024)

	s := NewSidecar()
	s.videoPort = conn.LocalAddr().(*net.UDPAddr).Port
	args := s.buildFFmpegArgs(SourceRequest{Width: 640, Height: 360, Framerate: 30, Bitrate: "800k", Volume: 100}, spec, false)
	joined := strings.Join(args, "\x00")
	joined = strings.Replace(joined, "color=c=black:s=640x360:r=1", "testsrc2=s=640x360:r=30:d=3", 1)
	args = strings.Split(joined, "\x00")

	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, getFfmpegPath(), append([]string{"-hide_banner", "-v", "error"}, args...)...)
	out := &tailBuffer{}
	cmd.Stderr = out
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = cmd.Process.Kill(); _ = cmd.Wait() }()

	// NAL types seen so far in the frame being read, keyed by its timestamp.
	var frameTS uint32
	var sps, pps, idr bool
	idrFrames, bare := 0, 0
	buf := make([]byte, 1500)
	for {
		_ = conn.SetReadDeadline(time.Now().Add(2 * time.Second))
		n, err := conn.Read(buf)
		if err != nil {
			break
		}
		var pkt rtp.Packet
		if pkt.Unmarshal(buf[:n]) != nil {
			continue
		}
		if pkt.Timestamp != frameTS {
			frameTS, sps, pps, idr = pkt.Timestamp, false, false, false
		}
		for _, nal := range h264NALTypes(pkt.Payload) {
			switch nal {
			case 7:
				sps = true
			case 8:
				pps = true
			case 5:
				// Sliced threads split one IDR frame into several slices.
				if idr {
					continue
				}
				idr = true
				idrFrames++
				if !sps || !pps {
					bare++
				}
			}
		}
	}
	// Three seconds at 30 fps with a 15-frame GOP is six IDR frames.
	if idrFrames < 4 {
		t.Fatalf("only %d IDR frames in the RTP output; ffmpeg said: %s", idrFrames, out.summary())
	}
	if bare != 0 {
		t.Fatalf("%d of %d IDR frames came without SPS and PPS ahead of them", bare, idrFrames)
	}
	t.Logf("%d IDR frames, each with SPS and PPS", idrFrames)
}

func TestFFmpegEncoderProbe(t *testing.T) {
	if os.Getenv("SIDECAR_FFMPEG_IT") != "1" {
		t.Skip("set SIDECAR_FFMPEG_IT=1 to run against a real ffmpeg")
	}
	t.Setenv("VAAPI_DEVICE", "/nonexistent/renderD128")
	caps := probeEncoders(runFFmpegProbe)
	for _, r := range caps.Encoders {
		t.Logf("%-10s available=%v err=%q", r.ID, r.Available, r.Error)
		if !r.Hardware && !r.Available {
			t.Errorf("software encoder %s should be available: %s", r.ID, r.Error)
		}
		if r.Backend == backendVAAPI && r.Available {
			t.Errorf("VAAPI encoder %s cannot be available without a VAAPI device", r.ID)
		}
	}
}

func TestFFmpegHardwareFailureFallsBackToSoftware(t *testing.T) {
	if os.Getenv("SIDECAR_FFMPEG_IT") != "1" {
		t.Skip("set SIDECAR_FFMPEG_IT=1 to run against a real ffmpeg")
	}
	// A regular file passes the presence check but cannot open as a VAAPI device.
	fake := t.TempDir() + "/renderD128"
	if err := os.WriteFile(fake, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("VAAPI_DEVICE", fake)
	t.Setenv("VAAPI_VERIFY_MS", "3000")

	s := NewSidecar()
	if err := s.StartRTP(); err != nil {
		t.Fatal(err)
	}
	defer func() {
		s.ffmpegLock.Lock()
		s.StopFFmpegLocked()
		s.ffmpegLock.Unlock()
	}()

	session, err := s.StartFFmpeg(SourceRequest{Width: 640, Height: 360, Framerate: 30, Bitrate: "800k", Volume: 100, Encoder: "h264_vaapi"})
	if err != nil {
		t.Fatal(err)
	}
	if session.Requested != "h264_vaapi" || session.Active != "h264" || session.Hardware {
		t.Fatalf("expected software h264 fallback, got %+v", session)
	}
	if session.FallbackReason == "" {
		t.Fatal("fallback must carry a reason")
	}
	if s.currentCodec() != codecH264 {
		t.Fatalf("fallback changed codec to %s", s.currentCodec())
	}
	t.Logf("fallback reason: %s", session.FallbackReason)
}

// TestFFmpegProgressFeedsHealth runs a deliberately slow encode (1080p60 VP8,
// best quality, one thread) and checks the tracker sees below-realtime speed.
func TestFFmpegProgressFeedsHealth(t *testing.T) {
	if os.Getenv("SIDECAR_FFMPEG_IT") != "1" {
		t.Skip("set SIDECAR_FFMPEG_IT=1 to run against a real ffmpeg")
	}
	h := newHealthTracker(modeLive, 0, nil)
	// Bounded run: a slow encode never finishes 20s of input in 8s; the
	// progress lines seen before the deadline are what matters.
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, getFfmpegPath(), "-hide_banner", "-nostdin", "-stats_period", "1",
		"-re", "-f", "lavfi", "-i", "testsrc2=s=1920x1080:r=60:d=20",
		"-c:v", "libvpx", "-cpu-used", "0", "-deadline", "good", "-threads", "1", "-b:v", "8000k",
		"-f", "null", "-")
	cmd.Stderr = h
	_ = cmd.Run()
	snap := h.snapshot(0, 0)
	if snap.Frames == 0 || snap.Speed <= 0 {
		t.Fatalf("no progress parsed: %+v", snap)
	}
	if snap.Speed >= 1 {
		t.Skipf("host encoded 1080p60 VP8 best-quality in realtime (%.2fx); cannot demonstrate a slow encode here", snap.Speed)
	}
	t.Logf("slow encode observed: speed=%.2fx fps=%.1f frames=%d", snap.Speed, snap.FPS, snap.Frames)
}

type rtpTrackStats struct {
	frames  int
	firstTS uint32
	lastTS  uint32
}

// TestFFmpegLiveHLSDiscontinuityDoesNotFreeze reproduces a stitched pre-roll
// ad (1080p30 starting at PTS 0) followed by #EXT-X-DISCONTINUITY and live
// content (720p60 with a +30 minute PTS jump in tfdt), matching Twitch's CMAF
// HLS stream. Video and audio RTP must continue past the boundary without
// freezing or jumping 30 minutes ahead.
func TestFFmpegLiveHLSDiscontinuityDoesNotFreeze(t *testing.T) {
	if os.Getenv("SIDECAR_FFMPEG_IT") != "1" {
		t.Skip("set SIDECAR_FFMPEG_IT=1 to run against a real ffmpeg")
	}
	t.Setenv("FFMPEG_EXTRA_INPUT_ARGS", "")
	t.Setenv("FFMPEG_EXTRA_OUTPUT_ARGS", "")
	t.Setenv("VIDEO_LIVE_PACING", "re")

	dir := t.TempDir()
	writeStitchedFMP4HLSFixture(t, dir)

	srv := httptest.NewServer(http.FileServer(http.Dir(dir)))
	defer srv.Close()

	vConn := listenLoopbackUDP(t, 4*1024*1024)
	aConn := listenLoopbackUDP(t, 1*1024*1024)

	s := NewSidecar()
	s.videoPort = vConn.LocalAddr().(*net.UDPAddr).Port
	s.audioPort = aConn.LocalAddr().(*net.UDPAddr).Port
	spec, _ := lookupEncoder("vp8")
	args := s.buildFFmpegArgs(SourceRequest{
		Source:    srv.URL + "/stitched.m3u8",
		Mode:      modeLive,
		Width:     1280,
		Height:    720,
		Framerate: 30,
		Bitrate:   "800k",
		Volume:    100,
	}, spec, false)

	var wg sync.WaitGroup
	var video, audio rtpTrackStats
	done := make(chan struct{})
	wg.Add(2)
	go collectRTPTrackStats(vConn, done, &wg, &video)
	go collectRTPTrackStats(aConn, done, &wg, &audio)

	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, getFfmpegPath(), append([]string{"-hide_banner", "-nostdin"}, args...)...)
	out := &tailBuffer{}
	cmd.Stderr = out
	runErr := cmd.Run()
	close(done)
	wg.Wait()
	if runErr != nil {
		t.Fatalf("ffmpeg exited with %v: %s", runErr, out.summary())
	}

	// 2s ad + 4s live = 6s @ 30fps (~180 frames). Before the fix, video froze
	// at the 2s ad boundary (~60 frames) or blew up with duplicate frames.
	if video.frames < 140 {
		t.Fatalf("video froze after discontinuity: got %d frames (want >= 140); ffmpeg: %s", video.frames, out.summary())
	}
	vSpan := time.Duration(int64(int32(video.lastTS-video.firstTS))) * time.Second / 90000
	if vSpan < 4*time.Second || vSpan > 10*time.Second {
		t.Fatalf("unexpected video RTP span %v across 6s stitched stream (frames=%d)", vSpan, video.frames)
	}
	if audio.frames < 220 {
		t.Fatalf("audio stalled after discontinuity: got %d Opus frames (want >= 220)", audio.frames)
	}
	t.Logf("stitched HLS OK: video=%d frames (%v span), audio=%d frames", video.frames, vSpan, audio.frames)
}

func listenLoopbackUDP(t *testing.T, readBuf int) *net.UDPConn {
	t.Helper()
	conn, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	_ = conn.SetReadBuffer(readBuf)
	return conn
}

func collectRTPTrackStats(conn *net.UDPConn, done <-chan struct{}, wg *sync.WaitGroup, stats *rtpTrackStats) {
	defer wg.Done()
	buf := make([]byte, 2048)
	var prev uint32
	hasPrev := false
	for {
		select {
		case <-done:
			return
		default:
		}
		_ = conn.SetReadDeadline(time.Now().Add(200 * time.Millisecond))
		n, err := conn.Read(buf)
		if err != nil {
			continue
		}
		var pkt rtp.Packet
		if pkt.Unmarshal(buf[:n]) != nil {
			continue
		}
		if hasPrev && pkt.Timestamp == prev {
			continue
		}
		if !hasPrev {
			stats.firstTS = pkt.Timestamp
			hasPrev = true
		}
		stats.lastTS = pkt.Timestamp
		prev = pkt.Timestamp
		stats.frames++
	}
}

func writeStitchedFMP4HLSFixture(t *testing.T, dir string) {
	t.Helper()
	// 2s 1080p30 ad starting at 0s, then 4s 720p60 live segments shifted +1800s.
	for _, cmdArgs := range [][]string{
		{
			"-hide_banner", "-v", "error", "-y",
			"-f", "lavfi", "-i", "testsrc2=s=1920x1080:r=30:d=2",
			"-f", "lavfi", "-i", "sine=f=440:d=2",
			"-c:v", "libx264", "-profile:v", "main", "-g", "30", "-x264-params", "repeat-headers=1",
			"-c:a", "aac", "-ar", "48000",
			"-f", "hls", "-hls_time", "2", "-hls_list_size", "0",
			"-hls_segment_type", "fmp4",
			"-hls_fmp4_init_filename", "ad_init.mp4",
			"-hls_segment_filename", filepath.Join(dir, "ad%d.m4s"),
			filepath.Join(dir, "ad.m3u8"),
		},
		{
			"-hide_banner", "-v", "error", "-y",
			"-f", "lavfi", "-i", "testsrc2=s=1280x720:r=60:d=4",
			"-f", "lavfi", "-i", "sine=f=880:d=4",
			"-c:v", "libx264", "-profile:v", "main", "-g", "60", "-x264-params", "repeat-headers=1",
			"-c:a", "aac", "-ar", "48000",
			"-f", "hls", "-hls_time", "2", "-hls_list_size", "0",
			"-hls_segment_type", "fmp4",
			"-hls_fmp4_init_filename", "live_init.mp4",
			"-hls_segment_filename", filepath.Join(dir, "live%d.m4s"),
			filepath.Join(dir, "live.m3u8"),
		},
	} {
		cmd := exec.Command(getFfmpegPath(), cmdArgs...)
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("generate fMP4 HLS fixture: %v: %s", err, out)
		}
	}

	scales := mp4TrackTimescales(t, filepath.Join(dir, "live_init.mp4"))
	if len(scales) < 2 {
		t.Fatalf("expected video and audio timescales in live_init.mp4, got %v", scales)
	}
	const jumpSecs = 1800
	for _, seg := range []string{"live0.m4s", "live1.m4s"} {
		shiftFMP4TFDT(t, filepath.Join(dir, seg), []uint64{jumpSecs * uint64(scales[0]), jumpSecs * uint64(scales[1])})
	}

	playlist := strings.Join([]string{
		"#EXTM3U",
		"#EXT-X-VERSION:7",
		"#EXT-X-TARGETDURATION:2",
		"#EXT-X-MEDIA-SEQUENCE:0",
		`#EXT-X-MAP:URI="ad_init.mp4"`,
		"#EXTINF:2.000000,",
		"ad0.m4s",
		"#EXT-X-DISCONTINUITY",
		`#EXT-X-MAP:URI="live_init.mp4"`,
		"#EXTINF:2.000000,",
		"live0.m4s",
		"#EXTINF:2.000000,",
		"live1.m4s",
		"#EXT-X-ENDLIST",
		"",
	}, "\n")
	if err := os.WriteFile(filepath.Join(dir, "stitched.m3u8"), []byte(playlist), 0o600); err != nil {
		t.Fatal(err)
	}
}

func mp4TrackTimescales(t *testing.T, initPath string) []uint32 {
	t.Helper()
	data, err := os.ReadFile(initPath)
	if err != nil {
		t.Fatal(err)
	}
	var scales []uint32
	for off := 0; ; {
		idx := bytes.Index(data[off:], []byte("mdhd"))
		if idx < 0 {
			break
		}
		p := off + idx + 4
		if p+24 > len(data) {
			break
		}
		ver := data[p]
		if ver == 0 {
			scales = append(scales, binary.BigEndian.Uint32(data[p+12:p+16]))
		} else if p+28 <= len(data) {
			scales = append(scales, binary.BigEndian.Uint32(data[p+20:p+24]))
		}
		off = p
	}
	return scales
}

func shiftFMP4TFDT(t *testing.T, segPath string, addPerTrack []uint64) {
	t.Helper()
	data, err := os.ReadFile(segPath)
	if err != nil {
		t.Fatal(err)
	}
	trafIdx := 0
	shiftMP4Boxes(data, addPerTrack, &trafIdx)
	if err := os.WriteFile(segPath, data, 0o600); err != nil {
		t.Fatal(err)
	}
}

func shiftMP4Boxes(data []byte, addPerTrack []uint64, trafIdx *int) {
	for p := 0; p+8 <= len(data); {
		size := mp4BoxSize(data[p:])
		if size < 8 || p+size > len(data) {
			return
		}
		body := data[p+8 : p+size]
		switch string(data[p+4 : p+8]) {
		case "moof":
			shiftMP4Boxes(body, addPerTrack, trafIdx)
		case "traf":
			shiftMP4Boxes(body, addPerTrack, trafIdx)
			*trafIdx++
		case "tfdt":
			if *trafIdx < len(addPerTrack) {
				patchTFDTBox(body, addPerTrack[*trafIdx])
			}
		}
		p += size
	}
}

func mp4BoxSize(box []byte) int {
	size := int(binary.BigEndian.Uint32(box[:4]))
	if size == 0 {
		return len(box)
	}
	return size
}

func patchTFDTBox(body []byte, delta uint64) {
	if len(body) < 8 {
		return
	}
	if body[0] == 1 && len(body) >= 12 {
		cur := binary.BigEndian.Uint64(body[4:12])
		binary.BigEndian.PutUint64(body[4:12], cur+delta)
		return
	}
	if body[0] == 0 {
		cur := binary.BigEndian.Uint32(body[4:8])
		binary.BigEndian.PutUint32(body[4:8], cur+uint32(delta))
	}
}
