# Manual upgrades and hub sockets

This source snapshot supplies no automatic Earmark update or deployment gate.
Deployment watching is unavailable: enabling it on the hub refuses startup.
An included source module is not a working updater or a promise of an
uninterrupted upgrade.

Before a manual upgrade, keep a verified private copy of the database, wiki,
configuration and any audio or attachments you need. A database-only backup
does not replace a missing wiki or a copy of recording files. Keep the previous
checkout and its data until you have checked the replacement. Do not put
credentials or collected data in Git.

Build and check a separate checkout first. Use the original installation's
documented stop/start process when changing its running files. Check that the
hub, workers and browser page use compatible versions. Loading a new server
does not replace an installed helper binary, a saved inbox hook or an older
dashboard page.

On a supported Linux hub, `earmark hub-sockets install` configures systemd to
hold the listening socket across a service restart. It changes service files
and can switch the service, so run it only as an intentional installation
action. It does not migrate the database, approve a release, run the omitted
deployment gate or make every part of an upgrade uninterrupted. Unknown
installer arguments are refused before installation work.

For the one-computer setup, use its [stop and resume instructions](setup.md#stop-resume-or-undo).
Keep the original account, data directory and checkout record together.
