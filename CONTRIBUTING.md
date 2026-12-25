# Contributing

Thanks for your interest in qualisleuth. This is a personal project; issues and small, focused pull requests are welcome.

## Local setup

```bash
npm install && npm run dev:all
```

## Before opening a PR

```bash
npm run typecheck && npm test && npm run eval:gate
```

- Keep changes small and scoped; explain the problem and the fix in the PR description.
- Add or update tests for behavior changes.
- Do not commit secrets, real customer data, or `.env` files. Demo/synthetic data only.
- Security issues: please do not open a public issue with exploit details; use GitHub's private vulnerability reporting if enabled, or contact the maintainer first.
