// SPDX-License-Identifier: Apache-2.0
//
// The public methods of the ring's classes, read from their source: a method with a doc comment that
// does not say @internal. The README test and the contract steps both read the classes with this one
// reader, so a method cannot be documented by one and left out of the other.

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const RING_SOURCE = resolve(import.meta.dirname, '..', '..', '..', 'src', 'ring');

/** One public method: the class it is declared on and its name. */
export interface PublicMethod {
  className: string;
  name: string;
}

const CLASS = /^export class (\w+)/;
const METHOD = /^ {2}(?:static )?(?:async )?([a-z]\w*)\(/;

/** The public methods of `file` in `src/ring`, in source order; the classes are read, not a list kept by hand. */
export function publicMethodsOf(file: string): PublicMethod[] {
  const lines = readFileSync(resolve(RING_SOURCE, file), 'utf8').split('\n');
  const found: PublicMethod[] = [];
  let className = '';
  lines.forEach((line, at) => {
    const declared = CLASS.exec(line);
    if (declared !== null) {
      className = declared[1] as string;
      return;
    }
    const match = METHOD.exec(line);
    if (match === null || line.includes('constructor(') || className === '') return;
    let start = at - 1;
    while (start >= 0 && /^\s*(\/\*\*|\*|.*\*\/$)/.test(lines[start] as string)) start -= 1;
    const comment = lines.slice(start + 1, at).join('\n');
    if (comment !== '' && !comment.includes('@internal')) found.push({ className, name: match[1] as string });
  });
  return found;
}
