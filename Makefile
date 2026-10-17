UUID := claude-usage@iam-shanmukha.github.io

.PHONY: pack install uninstall

pack:
	gnome-extensions pack --force .

install: pack
	gnome-extensions install --force $(UUID).shell-extension.zip
	@echo "Log out and back in (Wayland), then: gnome-extensions enable $(UUID)"

uninstall:
	gnome-extensions uninstall $(UUID)
