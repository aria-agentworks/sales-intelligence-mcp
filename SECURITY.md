# Security Policy

## Reporting Vulnerabilities

If you discover a security vulnerability in this project, please report it by emailing admin@ariaagent.agency.

## Supported Versions

| Version | Supported |
| ------- | ----------|
| 1.0.x   | Yes       |

## Security Measures

- All API keys are SHA-256 hashed before storage
- Payment webhooks use HMAC-SHA256 signature verification
- HTTPS enforced on all connections
- No sensitive data logged or stored in plaintext
