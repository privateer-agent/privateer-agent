# Privacy you can check

[← Back to the README](../../README.md)

## Private and verifiable inference

**NEAR AI Cloud** and **Tinfoil** run every model inside a **Trusted Execution
Environment**: a confidential VM where TLS ends *inside* the enclave, so prompts, weights
and outputs are hidden from the infrastructure provider, the model provider and the host.
Each request can produce a **cryptographic attestation** that it ran on genuine TEE hardware.

- The **status shield** shows the selected model's posture: 🟢 verified, 🟡 returned but
  unconfirmed, 🔴 no attestation.
- **`/verify`** fetches and checks the attestation on demand. For full quote-chain
  validation, take the printed report to the
  [NEAR AI Cloud Verifier](https://github.com/nearai/cloud-verifier) or the
  [Tinfoil verifier](https://github.com/tinfoilsh/tinfoil-cli).
- **What our server sees.** Signed in to a Privateer account, prompts to `tinfoil/*` and
  `phala/*` models are encrypted on your machine to the enclave it just checked, and our server
  relays them without being able to read them. `near/*` runs in an attested enclave too, but
  those prompts pass through our server readable. With your own provider key, they go straight
  to that provider.
- **Postures are labeled honestly.** A verified enclave (`cryptographic`), a pinned
  zero-retention route (`observable`) and a provider's retention promise (`policy`) are
  shown differently, so a claim never reads like a proof.

## The PII gate

Before a prompt goes to a channel that *isn't* verified private, Privateer scans it
**locally** for structured personal data: emails, phone numbers, SSNs, card numbers
(Luhn-checked), IBANs (mod-97), IP and MAC addresses. If it finds any, it offers to
**redact** or **send as-is**, and can remember your choice for the session. Detection is
deterministic and on-device, and it's skipped on an attested TEE or local model, which
can't read your prompt anyway. It's a best-effort safety net, not a guarantee.

Anything email-*shaped* matches, so some hits aren't personal data. **`/privacy allow
<value>`** takes an address (`me@acme.com`), a domain (`@acme.com`), an IPv4 block
(`10.0.0.0/8`), or an exact or globbed value. Entries live in `privacy.piiAllow` in
`~/.privateer/config.json`, apply from the next turn, and persist. `/privacy` lists them
and `/privacy unallow <value>` removes one. Reserved shapes like `example.com`, loopback
and `noreply@…` are allowed by default. `PI_PRIVACY_*` env vars and a
`pi-privacy.config.json` also work; a project-local file can only make the gate stricter.

Under **no quarter** there's nobody to ask, so the gate redacts, sends, and prints what it
masked.
