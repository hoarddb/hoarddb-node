# Held tests

These tests cover shared modules the ring client uses:

- `codec.test.ts`: the BSON value codec.
- `uri.test.ts`: the connection URI parser. The ring client's trust policy reads its `fingerprint` parameter.
- `scaffold.test.ts`: the format of the shared vector corpus.

`npm test` does not run them; it runs `test/unit` only. `npm run typecheck` compiles them, so their types stay checked. Put a new ring client test in `test/unit`, which runs on every `npm run check`.
