// SPDX-License-Identifier: Apache-2.0
//
// The connection the other examples of this folder share, read from the environment:
//   HOARDDB_ROOT_PASSWORD  the password the server was started with
//   HOARDDB_FINGERPRINT    the SHA256:... line the server logs at start
//   HOARDDB_ADDR           host:port of any node; localhost:7433 when unset
// RingClient.connect(options) is the same call with the trust policy and the login built by hand.
import { RingClient } from 'hoarddb';

export function connectFromEnv() {
  return RingClient.dial({
    address: process.env.HOARDDB_ADDR ?? 'localhost:7433',
    user: process.env.HOARDDB_ROOT_USER ?? 'admin',
    password: process.env.HOARDDB_ROOT_PASSWORD,
    fingerprint: process.env.HOARDDB_FINGERPRINT,
  });
}
