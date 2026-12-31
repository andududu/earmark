# Pending upload files

A worker keeps batches of collected records locally when its selected hub
cannot accept them. A dashboard device check counts every file in that spool,
including `.corrupt` and `.next` files. The count alone does not say that each
file is a complete batch ready to upload.

Keep a private copy before attempting recovery. Check the worker's own hub
address, connection and local log. For the guarded worker paths, a remote hub
needs HTTPS; literal loopback HTTP is for the same computer. Restore the
intended connection and let the ordinary worker retry. Replacing an address or
machine credential affects where collected data goes, so verify the destination
before changing it.

Do not delete pending files just to clear a warning. A `.corrupt` file can need
inspection, while `.next` can be an unfinished write. Keep those distinctions
when investigating a failed batch. The spool can contain prompts, paths,
conversation text and account observations; keep its contents out of source
repositories and public bug reports.

The snapshot CLI's `doctor` and `status` commands check build entries only.
They do not establish that the worker connected or that pending records arrived.
Use the dashboard device report and the worker's private log for that question.

[Setup and recovery](setup.md#recover-an-existing-installation) · [Privacy](privacy.md)
