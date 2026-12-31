/**
 * Test support: runs shell scripts against stand-ins, small scripts that answer for `docker`, `yarn` or
 * `openssl` because their folder comes first on PATH.
 *
 * Importing it keeps a test file, and everything that file starts, away from the real Docker. Windows cannot
 * start a shell script by its name and goes on to the next `docker` on PATH, the developer's own, where
 * `test-db` lists, starts and removes containers. Nothing can listen on port 0, so with this address any docker
 * that is not a stand-in fails. The root `test` script sets it as well, for the files that do not import this.
 */
import { execFileSync } from 'node:child_process';
import path from 'node:path';

export const NO_DOCKER = 'tcp://127.0.0.1:0';

process.env.DOCKER_HOST = NO_DOCKER;

const gitParts =
  process.platform === 'win32' ? execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim() : '';

/**
 * The bash that comes with Git for Windows; undefined elsewhere. `bash` on a Windows PATH can be WSL's, which
 * is another system: it has its own programs, its own Docker, and none of the environment set here.
 */
export const WINDOWS_BASH = gitParts ? path.resolve(gitParts, '../../../usr/bin/bash.exe') : undefined;

/** The part of a script's environment that makes it find the stand-ins in `bin`, and no real Docker or login. */
export function standInEnv(bin: string): { PATH: string; DOCKER_HOST: string; DOCKER_CONFIG: string } {
  // Outside Git Bash, PATH has neither cat nor openssl on Windows, and its own find and sort are other programs.
  const unixTools = gitParts
    ? [path.resolve(gitParts, '../../../usr/bin'), path.resolve(gitParts, '../../bin')]
    : [];

  return {
    PATH: [bin, ...unixTools, process.env.PATH].join(path.delimiter),
    DOCKER_HOST: NO_DOCKER,
    DOCKER_CONFIG: bin,
  };
}
