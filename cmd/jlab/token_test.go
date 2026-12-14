package main

import (
	"os"
	"path/filepath"
	"testing"
)

func TestSessionToken(t *testing.T) {
	root, other := t.TempDir(), t.TempDir()
	alias := filepath.Join(t.TempDir(), "alias")
	if err := os.Symlink(root, alias); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name     string
		previous *session
		root     string
		reuse    bool
	}{
		{name: "new session", root: root},
		{name: "legacy empty token", root: root, previous: &session{Root: root}},
		{name: "stopped session", root: root, reuse: true, previous: &session{Root: root, Token: "saved"}},
		{name: "dead server", root: root, reuse: true, previous: &session{Root: root, Token: "saved", Phase: running}},
		{name: "same directory alias", root: alias, reuse: true, previous: &session{Root: root, Token: "saved"}},
		{name: "different root", root: other, previous: &session{Root: root, Token: "saved"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			store := sessionStore{root: t.TempDir()}
			if tc.previous != nil {
				meta := *tc.previous
				meta.Name, meta.Port = "project", 8888
				if meta.Phase == "" {
					meta.Phase = stopped
				}
				if err := store.write(&meta); err != nil {
					t.Fatal(err)
				}
			}
			if err := store.update(func() error {
				token, err := store.token("project", tc.root)
				if err != nil {
					return err
				}
				if token == "" || (token == "saved") != tc.reuse {
					t.Fatal("unexpected token reuse")
				}
				otherToken, err := store.token("other", tc.root)
				if err == nil && (otherToken == "" || otherToken == token) {
					t.Fatal("separate sessions must have different nonempty tokens")
				}
				return err
			}); err != nil {
				t.Fatal(err)
			}
		})
	}
}

func TestSessionTokenRejectsCorruptMetadata(t *testing.T) {
	store := sessionStore{root: t.TempDir()}
	file := filepath.Join(store.dir("project"), "session.json")
	mustWrite(t, file, "{broken", 0o600)
	if err := store.update(func() error {
		_, err := store.token("project", t.TempDir())
		return err
	}); err == nil {
		t.Fatal("corrupt metadata must fail token lookup")
	}
	if mustRead(t, file) != "{broken" {
		t.Fatal("corrupt metadata was overwritten")
	}
}
