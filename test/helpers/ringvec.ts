// SPDX-License-Identifier: Apache-2.0
//
// ringvec, the Go codec as the reference (clients/wire/cmd/ringvec): the same request data in, the
// payload bytes out. The binary is built once from the sibling clients/wire module into build/ (which
// is not shipped), or named by HOARDDB_RINGVEC. A machine with neither the binary nor a Go toolchain is
// told what is missing instead of reporting a comparison that never happened.

import { execFile, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..', '..', '..');
const WIRE_MODULE = resolve(ROOT, '..', 'wire');
const BUILT = resolve(ROOT, 'build', 'ringvec');

let built: string | undefined;

/**
 * The reason a test that compares against ringvec is skipped, or undefined when the codec can run:
 * `HOARDDB_RINGVEC` names one, one is already built, or clients/wire is beside the package. The
 * exported driver repository ships neither the Go module nor a binary, so it skips and says so.
 */
export function ringvecSkip(): string | undefined {
  const given = process.env['HOARDDB_RINGVEC'];
  if (given !== undefined && given !== '') return undefined;
  if (existsSync(BUILT) || existsSync(WIRE_MODULE)) return undefined;
  return `the reference codec is not here: ${WIRE_MODULE} does not exist and HOARDDB_RINGVEC is unset, so the comparison ran nowhere`;
}

/** The binary to run: `HOARDDB_RINGVEC` when set, else the one built here from clients/wire/cmd/ringvec. */
export function ringvecPath(): string {
  const given = process.env['HOARDDB_RINGVEC'];
  if (given !== undefined && given !== '') return given;
  if (built !== undefined) return built;
  if (!existsSync(BUILT)) {
    if (!existsSync(WIRE_MODULE)) throw new Error(`${WIRE_MODULE} does not exist: the reference codec is clients/wire/cmd/ringvec, a sibling of clients/node. Set HOARDDB_RINGVEC to a built ringvec`);
    mkdirSync(resolve(ROOT, 'build'), { recursive: true });
    const build = spawnSync('go', ['build', '-o', BUILT, './cmd/ringvec'], { cwd: WIRE_MODULE, encoding: 'utf8' });
    if (build.error !== undefined || build.status !== 0) {
      throw new Error(`ringvec could not be built from ${WIRE_MODULE}: ${build.error?.message ?? build.stderr}. Install Go, or set HOARDDB_RINGVEC to a built clients/wire/cmd/ringvec`);
    }
  }
  built = BUILT;
  return built;
}

/** The hex ringvec writes for one request object. */
function encodeOne(binary: string, input: string): Promise<string> {
  return new Promise((resolveHex, reject) => {
    const child = execFile(binary, ['encode'], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error !== null) {
        reject(new Error(`ringvec encode refused ${input}: ${stderr.trim() === '' ? error.message : stderr.trim()}`));
        return;
      }
      resolveHex(stdout.trim());
    });
    child.stdin?.end(input);
  });
}

/** The hex ringvec writes for each input, in order, with `concurrency` processes at a time. */
export async function ringvecEncodings(inputs: readonly unknown[], concurrency = 16): Promise<string[]> {
  const binary = ringvecPath();
  const answers = new Array<string>(inputs.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const index = next;
      next += 1;
      const input = inputs[index];
      if (input === undefined) return;
      answers[index] = await encodeOne(binary, JSON.stringify(input));
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, inputs.length) }, worker));
  return answers;
}
