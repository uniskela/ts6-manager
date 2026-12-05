package main

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"unicode"
)

func resolveLocalMedia(source string) (string, error) {
	rel := strings.TrimPrefix(source, "media://")

	if rel == "" || strings.Contains(rel, "\\") ||
		strings.IndexFunc(rel, unicode.IsControl) >= 0 {
		return "", fmt.Errorf("invalid local media source")
	}

	for _, part := range strings.Split(rel, "/") {
		if part == "" || part == "." || part == ".." {
			return "", fmt.Errorf("invalid media path")
		}
	}

	switch strings.ToLower(filepath.Ext(rel)) {
	case ".mkv", ".mp4", ".avi", ".mov", ".webm", ".m4v":
	default:
		return "", fmt.Errorf("unsupported media extension")
	}

	configured := os.Getenv("LOCAL_VIDEO_ROOT")
	if configured == "" {
		return "", fmt.Errorf("LOCAL_VIDEO_ROOT is not configured")
	}

	root, err := filepath.Abs(configured)
	if err != nil {
		return "", err
	}

	root, err = filepath.EvalSymlinks(root)
	if err != nil {
		return "", err
	}

	file, err := filepath.EvalSymlinks(
		filepath.Join(root, filepath.FromSlash(rel)),
	)
	if err != nil {
		return "", err
	}

	relative, err := filepath.Rel(root, file)
	if err != nil || relative == ".." ||
		strings.HasPrefix(relative, ".."+string(os.PathSeparator)) ||
		filepath.IsAbs(relative) {
		return "", fmt.Errorf("media source outside permitted directory")
	}

	info, err := os.Stat(file)
	if err != nil || !info.Mode().IsRegular() {
		return "", fmt.Errorf("media source is not a regular file")
	}

	return file, nil
}
