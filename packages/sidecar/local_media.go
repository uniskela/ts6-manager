package main

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"unicode"
)

var errLocalMediaUnavailable = errors.New("local media unavailable")

func resolveLocalMedia(source string) (string, error) {
	rel, ok := strings.CutPrefix(source, "media://")

	if !ok || !fs.ValidPath(rel) || rel == "." ||
		strings.ContainsAny(rel, "\\:") ||
		strings.IndexFunc(rel, unicode.IsControl) >= 0 {
		return "", errLocalMediaUnavailable
	}

	switch strings.ToLower(filepath.Ext(rel)) {
	case ".mkv", ".mp4", ".avi", ".mov", ".webm", ".m4v":
	default:
		return "", errLocalMediaUnavailable
	}

	configured := os.Getenv("LOCAL_VIDEO_ROOT")
	if configured == "" {
		return "", errLocalMediaUnavailable
	}

	rootPath, err := filepath.Abs(configured)
	if err != nil {
		return "", errLocalMediaUnavailable
	}

	rootPath, err = filepath.EvalSymlinks(rootPath)
	if err != nil {
		return "", errLocalMediaUnavailable
	}

	if rootPath == filepath.VolumeName(rootPath)+string(os.PathSeparator) {
		return "", errLocalMediaUnavailable
	}

	root, err := os.OpenRoot(rootPath)
	if err != nil {
		return "", errLocalMediaUnavailable
	}
	defer root.Close()

	// Root-scoped access prevents validation from following
	// paths outside the administrator-configured media root.
	localPath := filepath.FromSlash(rel)

	info, err := root.Stat(localPath)
	if err != nil || !info.Mode().IsRegular() {
		return "", errLocalMediaUnavailable
	}

	// FFmpeg opens the path separately. The media mount must
	// remain read-only and its underlying storage trusted.
	return filepath.Join(rootPath, localPath), nil
}
