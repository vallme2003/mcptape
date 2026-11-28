# Contributing

Thanks for helping. Issues and pull requests are both welcome.

```sh
npm ci
npm test         # node --test, runs the .ts files directly
npm run typecheck
```

- Changes to the cassette format start as an issue, because other tools read the format.
- Add a test with every behavior change. Tests drive a real stdio server (`test/fixtures/server.mjs`).
- The project has no runtime dependencies. Please keep it that way unless an issue agrees otherwise.
- By contributing, you agree that your contribution is licensed under Apache-2.0.
