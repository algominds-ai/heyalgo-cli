# Security Policy

## Supported Versions

Security fixes are applied to the latest `0.x` release on `main`.

## Reporting a Vulnerability

Please report suspected security vulnerabilities privately to **security@algominds.ai** (or via GitHub Private Vulnerability Reporting on this repository).

Please include:
- A concise description of the issue and affected file/command
- Steps to reproduce or a minimal proof of concept
- Any suggested remediation

We acknowledge reports within 48 hours and work to publish a fix promptly. Please do not open public GitHub issues for undisclosed vulnerabilities.

## Built-In Security Guarantees

- **Zero runtime npm dependencies** (`dependencies: 0`), minimizing supply-chain attack surface (verified on every PR by Socket Security).
- **Strict secret scrubbing** across CLI errors, Neon/Upstash/OpenAI REST clients, and opt-in Sentry envelopes.
- **No credential-forwarding redirects** (`redirect: "error"` on outbound authenticated requests).
- **Fail-closed HTTP worker** (`heyalgo serve` disables `POST /api/*` unless `HEYALGO_SERVER_TOKEN` is set and validates Bearer tokens in constant time).
