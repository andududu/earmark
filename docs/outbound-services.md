# Choose an outside service and its use

Earmark's optional service requests use private `outbound.services` and
`outbound.uses` settings. They are separate from the coding tools' own sign-ins,
network activity and charges. Keep credentials in local private storage, never
in these examples or a repository.

For a guarded use to run, its use entry must be explicitly enabled and name the
matching service. That service must also be enabled with a supported credential
source. Model classification additionally requires the classifier feature to
be enabled, `allowLlm` set to `true`, and the same selected provider. A summary
has its own use choice; allowing classification does not authorize summaries.

| Service | Supported credential choice |
| --- | --- |
| Anthropic, OpenRouter and the separate diagnostic OpenRouter service | `configured`, `environment` or `configured-or-environment` |
| ElevenLabs and Telegram | `configured` |
| Local speech, Web Push, web fetches and update metadata | `none` |

`none` describes how that guarded request gets credentials. It does not mean
that the destination is local, harmless or free. A configured local speech
server can run on another computer and can process data further.

An old classifier permission or an audio key-file path alone no longer grants
the classification or cloud speech/transcription choices. Some other explicit
feature choices in an existing configuration are preserved during migration.
Review the saved settings instead of assuming a server update starts with
fresh defaults.

Cloud speech, transcription, the voice catalogue and their fallback uses are
separate. Selecting a local voice with no usable address stops playback rather
than silently selecting a cloud voice. Restoring that address is different from
explicitly choosing a cloud voice. Paid call answering can send live previews
and recent call history before words are added to chat.

The update-related service entry does not enable the snapshot's omitted
automatic updater or deployment watcher. Independent helper scripts, native
dictation and local-speech transports can have their own rules. The guarded
hub transport requires HTTPS for remote computers or literal loopback HTTP on
the same computer; do not assume that changing it rewrites an older saved hook
or controls every other tool's requests.

See [Privacy and data](privacy.md#what-can-leave-the-computer) for the data each
feature can send. Turning off one use does not turn off all uses of its provider.
