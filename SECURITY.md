# Security

People open production logs in bytesift, full of customer data, so its main promise is that a
file never leaves the machine it's on. A weakness in that promise is the most serious kind of bug
this project can have.

## Reporting a weakness

Please report it privately, not in a public issue:

1. Open the repository's **Security** tab on GitHub.
2. Choose **Report a vulnerability** and describe what you found.

Include the browser and version, what you did, and what happened. If a file is needed to show the
problem, make one up or use the sample generator (`bytesift-gen`). Never send real log data.

I'll reply within a week to say I've seen it, and keep you told as I work on a fix. Once it's
fixed and released, I'll credit you in the release notes, unless you'd rather I didn't.

## What counts

Anything that breaks one of these:

- **Nothing leaves the page.** Log content, file names or anything derived from them reaching
  another address, by any route: a request, a link, an image, a font, a form, or a way around the
  Content Security Policy written into the page.
- **Log text is only ever shown as text.** A log line, a field name or a value that is run as
  code, inserted as HTML, or styled by the file's content.
- **A file can't take the tab down.** A crafted file, gzip file or search that makes bytesift use
  unbounded memory or time, crash a worker in a way that loses work, or write outside the
  browser's private storage.
- **Stored data stays private.** Saved indexes or unpacked copies that another site could read,
  or that are written without being asked for.
- **Log content stays out of messages.** Log text appearing in an error message, the browser
  console or a URL.

Ordinary bugs, wrong answers included, are welcome as public issues.

## Versions

Fixes go into the latest release and the `main` branch, which is what the published site runs.
