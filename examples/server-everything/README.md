# Example: mcptape with the official MCP reference server

[`@modelcontextprotocol/server-everything`](https://www.npmjs.com/package/@modelcontextprotocol/server-everything) is the MCP project's reference server. It exercises most of the protocol: tools, structured content, images, sampling, elicitation, roots, progress and logging.

`client.mjs` stands in for your agent. It's a minimal MCP client that makes a fixed list of tool calls (`calls.json`) and answers the server's sampling and elicitation requests with canned replies.

```sh
npm install

npm run record     # live session through mcptape → tapes/golden.json
npm run inspect    # what was recorded
npm run replay     # same session, no server, --strict

npm run record-changed                             # a run with one argument changed and two calls dropped
npx mcptape diff tapes/golden.json tapes/changed.json --ignore 'content.*.data'
```

The diff:

```
~ get-sum arguments changed
    before: {"a":2,"b":40}
    after:  {"a":2,"b":41}
    result before: {"content":[{"text":"The sum of 2 and 40 is 42.","type":"text"}]}
    result after:  {"content":[{"text":"The sum of 2 and 41 is 43.","type":"text"}]}
- trigger-elicitation-request({})
- trigger-long-running-operation({"duration":2,"steps":2})

3 difference(s).
```

`--ignore 'content.*.data'` leaves image bytes out of the comparison.

## What this shows

- **Redaction:** `calls.json` sends a (fake) GitHub token. The client sees it, but `tapes/golden.json` contains `[REDACTED:github-token]` instead.
- **Server-initiated requests:** the sampling, elicitation and `roots/list` requests the server makes mid-call are recorded and replayed in position, and replay waits for the client's answer.
- **Speed:** the 2-second `trigger-long-running-operation` returns instantly on replay. Add `--realtime` to keep the recorded latency.

`npm test` runs all of the above and checks each point. It runs in mcptape's CI against every change.

`tapes/golden.json` is committed so you can browse a real cassette.
