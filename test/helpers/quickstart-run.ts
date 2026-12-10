// SPDX-License-Identifier: Apache-2.0
//
// Runs a program the way the README says to: a file in a project folder whose `hoarddb` import resolves to a
// package, with the environment variables of the quickstart, against the one-node rig. The unit test points
// the import at the compiled sources; the packed-install check points it at the tarball's install.

import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { startQuickstartRig } from './quickstart-rig.js';

export interface QuickstartRun {
  code: number | null;
  stdout: string;
  stderr: string;
  /** The requests the rig saw, in order. */
  seen: string[];
}

/** The fenced blocks of a markdown file: the language word and the text. */
export function fencedBlocks(markdown: string): { lang: string; text: string }[] {
  const blocks: { lang: string; text: string }[] = [];
  const fence = /^```([a-z]*)\n([\s\S]*?)^```$/gm;
  for (let match = fence.exec(markdown); match !== null; match = fence.exec(markdown)) blocks.push({ lang: match[1] as string, text: match[2] as string });
  return blocks;
}

/** The README block that holds the quickstart program: the first js block that imports RingClient. */
export function quickstartOf(markdown: string): string {
  const found = fencedBlocks(markdown).find((block) => block.lang === 'js' && block.text.includes('RingClient.dial'));
  if (found === undefined) throw new Error('the README has no js block that calls RingClient.dial');
  return found.text;
}

/** Writes `source` as first.mjs in `project` and runs it against a fresh rig. */
export async function runQuickstart(source: string, project: string, timeoutMs = 60_000): Promise<QuickstartRun> {
  const rig = await startQuickstartRig();
  try {
    writeFileSync(join(project, 'first.mjs'), source);
    const child = spawn(process.execPath, ['first.mjs'], {
      cwd: project,
      env: { ...process.env, HOARDDB_ROOT_PASSWORD: rig.password, HOARDDB_FINGERPRINT: rig.fingerprint, HOARDDB_ADDR: rig.address, HOME: project },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    const code = await new Promise<number | null>((resolve) => child.on('close', resolve));
    clearTimeout(timer);
    return { code, stdout, stderr, seen: rig.seen };
  } finally {
    await rig.stop();
  }
}
