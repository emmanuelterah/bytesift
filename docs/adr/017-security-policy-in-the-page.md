# ADR-017: The security policy is written into the page

- **Status:** Accepted
- **Date:** 2026-11-28

## Context

"Your logs never leave your machine" should be enforced by the browser, not just promised.
Security headers depend on the web host, and many static hosts don't let you set them.

## Decision

Every production build carries a Content Security Policy in the page itself, added by
`web/vite.config.ts`. It lets the page load only its own files and send data nowhere else. The
stats bar also counts the page's network requests after loading (§9).

## Consequences

- The protection travels with the page, on any host.
- No inline styles or scripts are allowed, so fixed sizes go in CSS classes (§16).
- The policy may only get stricter (`CONTRIBUTING.md` §9).
- The development server doesn't apply it, so the preview build is the one to check.
