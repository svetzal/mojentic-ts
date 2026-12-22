import { Script } from 'node:vm';

const testAll = new Script('texts.map((text) => regex.test(text))');

/**
 * Runs a regular expression in V8 with a real time limit.
 *
 * Internal. JavaScript cannot stop a match from the same thread, but `node:vm` can: its
 * timeout interrupts V8 in the middle of a match. The context only lends its timeout. It is
 * not a security boundary, and no untrusted code runs in it.
 *
 * It has no logic, so that specs can replace it and never wait on a real limit.
 */
export class MatchEngineGateway {
  /** Throws an error with the code `ERR_SCRIPT_EXECUTION_TIMEOUT` if the limit passes. */
  run(regex: RegExp, texts: readonly string[], timeoutMs: number): boolean[] {
    return testAll.runInNewContext({ regex, texts }, { timeout: timeoutMs });
  }
}
