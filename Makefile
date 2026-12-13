UUID := claude-usage@iam-shanmukha.github.io

.PHONY: pack install uninstall

pack:
	gnome-extensions pack --force --extra-source=accounts.js --extra-source=pricing.js --extra-source=tokens.js --extra-source=tokenView.js --extra-source=scan-cli.js .

install: pack
	gnome-extensions install --force $(UUID).shell-extension.zip
	@echo "Log out and back in (Wayland), then: gnome-extensions enable $(UUID)"

uninstall:
	gnome-extensions uninstall $(UUID)
