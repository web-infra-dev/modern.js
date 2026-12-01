import { spawn } from 'child_process';
import { fs } from '@modern-js/utils';
import { CHILD_LOG_PREFIX, LOG_PREFIX } from './core';

const MAX_CAPTURED_LOG_LINES = 40;

/**
 * The child runs the same CLI entry as the current process (`modern`, or a
 * framework built on top of it), so `process.argv[1]` is the default.
 */
export const resolveCliEntry = (cliPath?: string): string => {
  if (cliPath) {
    if (fs.existsSync(cliPath)) {
      return cliPath;
    }
    throw new Error(`${LOG_PREFIX} "cliPath" does not exist: ${cliPath}`);
  }
  const current = process.argv[1];
  if (current && fs.existsSync(current)) {
    return current;
  }
  throw new Error(
    `${LOG_PREFIX} Cannot locate the CLI entry for the server build process. Pass the "cliPath" option.`,
  );
};

const pipePrefixedLines = (
  stream: NodeJS.ReadableStream | null,
  target: NodeJS.WriteStream,
  recentLines: string[],
): void => {
  if (!stream) {
    return;
  }
  let remainder = '';
  const push = (line: string) => {
    target.write(`${CHILD_LOG_PREFIX} ${line}\n`);
    recentLines.push(line);
    if (recentLines.length > MAX_CAPTURED_LOG_LINES) {
      recentLines.shift();
    }
  };
  stream.on('data', (chunk: Buffer | string) => {
    remainder += chunk.toString();
    const parts = remainder.split('\n');
    remainder = parts.pop() ?? '';
    for (const line of parts) {
      push(line);
    }
  });
  stream.on('end', () => {
    if (remainder) {
      push(remainder);
    }
  });
};

export type ServerBuildOutcome = { ok: true } | { ok: false; error: Error };

export const spawnServerBuildProcess = (params: {
  cliEntry: string;
  appDirectory: string;
  childEnv: NodeJS.ProcessEnv;
  args: string[];
}): Promise<ServerBuildOutcome> =>
  new Promise<ServerBuildOutcome>(resolve => {
    const recentLines: string[] = [];
    const child = spawn(
      process.execPath,
      [params.cliEntry, 'build', ...params.args],
      {
        cwd: params.appDirectory,
        env: params.childEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );

    pipePrefixedLines(child.stdout, process.stdout, recentLines);
    pipePrefixedLines(child.stderr, process.stderr, recentLines);

    const terminateChild = () => {
      if (child.exitCode === null && !child.killed) {
        child.kill('SIGTERM');
      }
    };
    process.on('exit', terminateChild);
    process.on('SIGINT', terminateChild);
    process.on('SIGTERM', terminateChild);

    const detach = () => {
      process.off('exit', terminateChild);
      process.off('SIGINT', terminateChild);
      process.off('SIGTERM', terminateChild);
    };

    child.on('error', error => {
      detach();
      resolve({ ok: false, error });
    });

    child.on('close', (code, signal) => {
      detach();
      if (code === 0) {
        resolve({ ok: true });
        return;
      }
      const tail = recentLines.length > 0 ? `\n${recentLines.join('\n')}` : '';
      resolve({
        ok: false,
        error: new Error(
          `${LOG_PREFIX} Server build process failed (code=${String(code)}, signal=${String(signal)}).${tail}`,
        ),
      });
    });
  });
