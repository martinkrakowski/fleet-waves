# @fleet-waves/contracts

What a client of the Fleet Waves `/v1` API may rely on. No dependencies. ES modules only.

```sh
npm install @fleet-waves/contracts
```

- `@fleet-waves/contracts/api`: the scopes, the promised routes with their scope, and parsers for the response envelope
  and for the `result` of each promised route. A parser returns a new object with only the promised fields, or `null`
  when the value does not have the promised form. Give it parsed JSON whose size you have already limited. A list has
  at most 1,000 entries, except the questions of `GET /v1/questions`: without `limit` the API caps nothing
  there, and a caller may ask for a page.
- `@fleet-waves/contracts/testing`: `describeApiRoutesContract(request, { describe, it, expect })`, a test suite to run
  against an implementation of these routes.

A field that the package does not know is ignored, so a newer server does not break an older client. Removing or
narrowing anything is a new major version; a new route or optional field is a minor one.

```ts
import { parseEnvelope, parseRunsResult } from '@fleet-waves/contracts/api';

const envelope = parseEnvelope(JSON.parse(text));
const runs = envelope === null ? null : parseRunsResult(envelope.result);
```

Licensed under Apache-2.0, see `LICENSE`. The rest of the repository has another licence.
