# Contributing to Dot2API

Use Node.js 22.13 or newer. The gateway and core tests use built-in modules. From the repository root, run

```sh
node --test
node bin/dot2api.mjs demo
```

The demo verifies a signed callback, completes a simulated personal job and checks member isolation. No live account or credentials are required. See [verification](docs/verification.md) for SDK and load checks.

## Propose a change

1. Describe the behavior you want to change and how to reproduce it with synthetic input.
2. Keep the patch focused. Add a regression test for behavior changes and update the [relevant guide](docs/README.md).
3. Use temporary state, loopback HTTP and simulated workers. Preserve the separation between member text requests and personal jobs. Test denied requests as well as successful ones.
4. In the pull request, include the Node.js version, commands run, results and any checks you skipped.

Keep private state, credentials, real prompts and identifying logs out of issues and patches. Follow the [security reporting instructions](SECURITY.md#report-a-vulnerability) for vulnerabilities.
