import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { basename, isAbsolute } from 'node:path';
import type { PreparationInput } from '../../contracts/preparation.js';
import type { LocalProjectRegistration } from '../../contracts/preparation.js';
import type { TaskSnapshot } from '../../contracts/localTask.js';
import { requireContract, parseProject, relativePath } from '../../contracts/project.js';
import { taskPrivatePath } from '../../policy/localTask.js';
import { digest, readProjectFile } from '../artifacts/files.js';

function definitionPath(value: unknown) {
  const path = relativePath(value);
  requireContract(!taskPrivatePath(path), 'task-private-input');
  return path;
}

export function parseDefinitionFiles(value: unknown): string[] {
  requireContract(Array.isArray(value) && value.length > 0, 'task-check-definition-files');
  const paths = Array.from(value, definitionPath);
  requireContract(new Set(paths).size === paths.length, 'task-check-definition-files');
  return paths;
}

export function implicitNodeDefinition(executable: string, args: readonly string[]): string[] {
  const env = basename(executable) === 'env';
  const runtime = env ? args[0] : executable;
  const script = args[env ? 1 : 0];
  if (
    !runtime ||
    basename(runtime) !== 'node' ||
    !script ||
    script.startsWith('-') ||
    !/[.][cm]?js$/u.test(script)
  )
    return [];
  return [definitionPath(script.replace(/^(?:\.\/)+/u, ''))];
}

function resolveExecutable(name: string) {
  return realpathSync(
    isAbsolute(name) ? name : execFileSync('which', [name], { encoding: 'utf8' }).trim(),
  );
}

const yarnName = /^yarn(?:pkg)?(?:-[0-9][\w.-]*)?(?:\.[cm]?js)?$/iu;
const unsupported = 'task-yarn-command-unsupported';

function resolveCommand(command: LocalProjectRegistration['commands'][string]) {
  const executable = resolveExecutable(command.executable);
  const files =
    command.definitionFiles === undefined ? [] : parseDefinitionFiles(command.definitionFiles);
  const args = [...command.args];
  // Resolve a plain env launcher before recording the digest. Pinning env alone
  // would allow PATH to select another Yarn installation at execution time.
  const env =
    executable === '/usr/bin/env' &&
    args.length > 0 &&
    !args[0]!.startsWith('-') &&
    !args[0]!.includes('=');
  const name = env ? args[0]! : command.executable;
  const absoluteOrOnPath = isAbsolute(name) || !name.includes('/');
  const target = env && absoluteOrOnPath ? resolveExecutable(name) : executable;
  if (yarnName.test(basename(name)) || yarnName.test(basename(target))) {
    requireContract(absoluteOrOnPath, unsupported);
    const scriptArgs = env ? args.slice(1) : args;
    const script = scriptArgs.at(-1);
    requireContract(
      (scriptArgs.length === 1 && script === 'validate') ||
        (scriptArgs.length === 2 &&
          scriptArgs[0] === 'run' &&
          typeof script === 'string' &&
          /^[a-zA-Z0-9][a-zA-Z0-9:._-]*$/u.test(script)),
      unsupported,
    );
    return {
      executable: target,
      args: scriptArgs,
      definitionFiles: [...new Set(['package.json', ...files])],
      packageScript: script,
    };
  }
  // Indirect launches cannot use the ordinary executable-only fallback.
  requireContract(
    !args.some((arg) => arg.split(/[\s"'=;|&]+/u).some((token) => yarnName.test(basename(token)))),
    unsupported,
  );
  return { executable, args, ...(files.length ? { definitionFiles: files } : {}) };
}

export function captureRegistration(value: LocalProjectRegistration): LocalProjectRegistration {
  requireContract(
    value.taskBackend === undefined || value.taskBackend === 'required',
    'backend-registration-invalid',
  );
  return {
    ...value,
    project: parseProject(value.project),
    commands: structuredClone(value.commands),
  };
}

export function checkRegisteredCommands(
  registration: LocalProjectRegistration,
  checks: readonly string[],
): void {
  for (const check of checks) {
    requireContract(Object.hasOwn(registration.commands, check), 'unregistered-check');
    const command = registration.commands[check]!;
    requireContract(
      command.executable.length > 0 && Array.isArray(command.args),
      'invalid-registered-command',
    );
  }
}

export function resolveRegisteredCommands(
  registration: LocalProjectRegistration,
  checks: readonly string[],
): TaskSnapshot['commands'] {
  const commands: TaskSnapshot['commands'] = {};
  for (const name of new Set(checks)) {
    const command = registration.commands[name];
    requireContract(
      Object.hasOwn(registration.commands, name) &&
        command !== undefined &&
        command.executable.length > 0 &&
        Array.isArray(command.args) &&
        command.args.every((arg) => typeof arg === 'string'),
      'task-command-unregistered',
    );
    const timeoutMs = command.timeoutMs ?? 1200000;
    requireContract(
      Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 1200000,
      'task-check-timeout-invalid',
    );
    const resolved = resolveCommand(command);
    commands[name] = {
      ...resolved,
      timeoutMs,
      sha256: digest(readFileSync(resolved.executable)),
    };
  }
  return commands;
}

export function preparationInputs(workspace: string, input: PreparationInput) {
  const paths = [
    ...new Set([
      ...input.project.rules,
      ...input.project.roles.map((role) => role.profile),
      input.card,
    ]),
  ];
  return paths.map((path) => {
    const bytes = readProjectFile(workspace, path);
    return { path, sha256: digest(bytes), bytes: bytes.length };
  });
}
