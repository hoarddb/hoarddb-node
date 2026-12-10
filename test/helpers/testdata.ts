// SPDX-License-Identifier: Apache-2.0
//
// Where the shared corpus lives. In the monorepo the vectors sit in clients/testdata/, one level
// beside the package; in the exported repository, where this package is the root, they sit in its
// own testdata/. Both are read in place, package first: a copy is never made.
//
// Every reader goes through here: the test helpers beside this file and
// scripts/gen-ring-constants.mjs, which imports this file rather than resolving the corpus again.

import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * The absolute path of the corpus file `relativePath` ("driver-vectors/v1.json", "bson-vectors/v1.json").
 *
 * The package's own `testdata/` is looked in first, then the `testdata/` beside it. `packageRoot`
 * defaults to the working directory, which npm sets to the package for every script. A file that is
 * in neither place reports both paths it looked in.
 */
export function testdataPath(relativePath: string, packageRoot: string = process.cwd()): string {
  const packageTree = resolve(packageRoot, 'testdata', relativePath);
  const sharedTree = resolve(packageRoot, '..', 'testdata', relativePath);
  for (const candidate of [packageTree, sharedTree]) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(`vectors file "${relativePath}" not found: looked in ${packageTree} and ${sharedTree}`);
}
