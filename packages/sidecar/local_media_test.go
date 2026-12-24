package main

import (
	"os"
	"path/filepath"
	"testing"
)

func TestResolveLocalMediaSecurity(t *testing.T) {
	root := t.TempDir()
	outside := t.TempDir()

	t.Setenv("LOCAL_VIDEO_ROOT", root)

	valid := filepath.Join(root, "movie.mp4")

	if err := os.WriteFile(valid, []byte("fixture"), 0600); err != nil {
		t.Fatal(err)
	}

	external := filepath.Join(outside, "outside.mp4")

	if err := os.WriteFile(external, []byte("fixture"), 0600); err != nil {
		t.Fatal(err)
	}

	if err := os.Mkdir(filepath.Join(root, "directory.mp4"), 0700); err != nil {
		t.Fatal(err)
	}

	t.Run("valid media", func(t *testing.T) {
		got, err := resolveLocalMedia("media://movie.mp4")
		if err != nil || got != valid {
			t.Fatalf("unexpected result: %q, %v", got, err)
		}
	})

	rejected := []struct {
		name   string
		source string
	}{
		{"missing prefix", "movie.mp4"},
		{"empty path", "media://"},
		{"absolute path", "media:///movie.mp4"},
		{"parent traversal", "media://../movie.mp4"},
		{"nested traversal", "media://a/../../movie.mp4"},
		{"current directory", "media://./movie.mp4"},
		{"empty component", "media://a//movie.mp4"},
		{"backslash traversal", "media://..\\movie.mp4"},
		{"drive path", "media://C:/movie.mp4"},
		{"control character", "media://movie\n.mp4"},
		{"unsupported extension", "media://secret.txt"},
		{"missing file", "media://missing.mp4"},
		{"directory", "media://directory.mp4"},
	}

	for _, tc := range rejected {
		t.Run(tc.name, func(t *testing.T) {
			got, err := resolveLocalMedia(tc.source)
			if got != "" || err != errLocalMediaUnavailable {
				t.Fatalf("unexpected result: %q, %v", got, err)
			}
		})
	}

	t.Run("external symlink", func(t *testing.T) {
		if err := os.Symlink(
			external,
			filepath.Join(root, "escape.mp4"),
		); err != nil {
			t.Skipf("symlinks unavailable: %v", err)
		}

		got, err := resolveLocalMedia("media://escape.mp4")
		if got != "" || err != errLocalMediaUnavailable {
			t.Fatalf("external symlink accepted: %q, %v", got, err)
		}
	})

	t.Run("missing configuration", func(t *testing.T) {
		t.Setenv("LOCAL_VIDEO_ROOT", "")

		got, err := resolveLocalMedia("media://movie.mp4")
		if got != "" || err != errLocalMediaUnavailable {
			t.Fatalf("unexpected result: %q, %v", got, err)
		}
	})

	t.Run("filesystem root rejected", func(t *testing.T) {
		t.Setenv(
			"LOCAL_VIDEO_ROOT",
			filepath.VolumeName(root)+string(os.PathSeparator),
		)

		got, err := resolveLocalMedia("media://movie.mp4")
		if got != "" || err != errLocalMediaUnavailable {
			t.Fatalf("unexpected result: %q, %v", got, err)
		}
	})
}
