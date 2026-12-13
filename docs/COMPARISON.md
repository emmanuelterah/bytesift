# How bytesift compares

Plenty of good tools open large log files. This page sets bytesift beside the ones people are most
likely to reach for instead, so you can pick the right one for the job, which won't always be
bytesift.

I checked each tool's own description of its features in December 2026. A dash means the feature
wasn't in that description, not that the tool certainly lacks it: projects change, and I may have
missed something. If an entry is wrong or out of date, please open an issue and I'll fix it.

## At a glance

| | bytesift | lnav | klogg | Toolong | LogViewPlus | Log Voyager | LogSieve |
|---|---|---|---|---|---|---|---|
| Runs in | A browser tab | A terminal | A desktop app | A terminal | A Windows app | A browser tab | A browser tab |
| To install | Nothing | A package | An installer | A Python package | An installer | Nothing | Nothing |
| Licence | MIT, free | BSD, free | GPL-3.0, free | Open source, free | Paid, with a trial | MIT, free | Open source, free |
| Files of several GB | Yes | Yes | Yes, 10 GB and more | Yes | In sections of 10 to 100 MB | Yes, 10 GB and more | 1 GB and more |
| Reads fields of | JSON lines, logfmt, CSV | Many formats, logfmt and JSON lines among them | Plain text | JSON lines, shown pretty-printed | Its parsers: patterns, JSON, XML, delimited text and more | JSON, shown pretty-printed | Timestamps, levels and multi-line entries |
| Searching | A search language on fields, plus text and regular expressions | Regular expressions, and SQL | Regular expressions joined with AND, OR, NOT | Text | Filters, and SQL | Text, with a case toggle | Filters |
| Answers searches on kept fields from memory | Yes | — | — | — | — | — | — |
| Lines over time | Yes, a timeline | Yes, a histogram | — | — | Yes, graphs | — | Summary statistics |
| Counts a field's values | Yes | With SQL | — | — | With SQL and dashboards | — | Summary statistics |
| Several files, merged by time | Yes, up to 16 | Yes | — | Yes | Yes | — | — |
| Compressed files | gzip | gzip and others | — | bz2 | Yes | — | — |
| Follows a file as it grows | No | Yes | Yes | Yes | Yes | — | — |
| Remote files | No | Yes | From a URL | — | Yes, FTP and SFTP | — | — |
| Answers checked against a second implementation | Yes, every search and count | — | — | — | — | — | — |

Hosted log platforms, such as Datadog, Splunk, Elastic and Grafana Loki, do a different job: they
collect logs from running systems continuously, keep them, and alert on them. bytesift is for the
moment you're holding a file, often one you can't or shouldn't upload.

## Where bytesift is the better choice

- **The file can't leave the machine, and nothing can be installed.** bytesift is a web page:
  open it and drop the file in. The file is read where it is, and the page carries a security
  policy that lets it send nothing anywhere. The File page counts requests, so you can check.
  That suits a support engineer handed a customer's logs, or someone on call on a locked-down
  laptop.
- **You want to ask questions of fields, quickly.** `status >= 500 AND latency_ms > 1200` is
  answered from fields kept in memory, usually without reading the file again: 7 ms on 2.9 million
  lines in the measurements in the README. Text searches run on every core.
- **You want to find when something started.** The timeline shows matches over time, and
  dragging across it searches that stretch. Counts show which service, status or path stands out.
- **Several files tell one story.** Up to 16 files, in different formats, are merged into one list
  in time order, and searched and counted as one.
- **You need to trust the answers.** Every search and count is checked against a separate plain
  TypeScript version written from the documentation, on generated and deliberately awkward files,
  and the built site is checked the same way in Chromium, Firefox and WebKit.

## Where another tool is the better choice

- **Following a live file.** bytesift reads a file as it is when opened. lnav, klogg, Toolong and
  LogViewPlus follow a file as it grows.
- **Logs on a server.** lnav and LogViewPlus can open remote files, and lnav runs in the terminal
  you're already logged into. bytesift needs the file on your machine.
- **Free-form text logs with your own line format.** lnav and LogViewPlus let you describe a format
  and then use its fields. bytesift reads fields only from JSON lines, logfmt and CSV, and searches
  other files as plain text.
- **Full SQL.** lnav and LogViewPlus can join, group and aggregate with SQL. bytesift counts one
  field's values and lines over time, and doesn't go further.
- **Very large files of plain text, searched with regular expressions.** klogg is a fast, mature
  native app built for exactly that.
- **Phones.** bytesift is for desktop browsers only, since mobile browsers give a tab far less
  memory.

## Other browser tools

Log Voyager and LogSieve also open logs in the browser without uploading them, and both are worth
a look. Log Voyager is built around viewing very large files quickly, with pretty-printed JSON and
bookmarks to jump between. LogSieve picks out timestamps, levels and multi-line entries in plain
text logs and filters them. bytesift goes further into structured logs: a search language on
fields, answers from memory, a timeline, counts, and several files merged by time.
