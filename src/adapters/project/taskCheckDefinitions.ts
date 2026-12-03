import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';
import type { TaskSnapshot, TaskTree } from '../../contracts/localTask.js';
import type { ArtifactRef } from '../../contracts/preparation.js';
import { object, requireContract } from '../../contracts/project.js';
import { controlRef } from '../../policy/readerControl.js';
import { implicitNodeDefinition } from './preparation.js';

type Command = TaskSnapshot['commands'][string];
type Read = (ref: ArtifactRef) => Buffer;
const missing = 'task-check-definition-missing';
const unconfirmed = 'task-checks-unconfirmed';

function version(tree: TaskTree, path: string) {
  return tree.files.find((file) => file.path === path)?.version ?? null;
}

function scripts(tree: TaskTree, read: Read): Record<string, unknown> {
  const manifest = version(tree, 'package.json');
  if (!manifest) return {};
  const bytes = read(manifest.content);
  try {
    return object(object(JSON.parse(bytes.toString('utf8'))).scripts);
  } catch {
    // A deleted or malformed candidate manifest must still produce a refusal receipt.
    return {};
  }
}

function launcherConfig(root: string) {
  return ['.yarnrc', '.yarnrc.yml'].filter(
    (path) => lstatSync(join(root, path), { throwIfNoEntry: false }) !== undefined,
  );
}

export function requireSupportedLauncher(root: string, command: Command) {
  if (command.packageScript !== undefined)
    requireContract(launcherConfig(root).length === 0, 'task-check-launcher-config');
}

// Always select paths from the trusted tree. A replacement script cannot narrow this set.
export function checkDefinitions(original: TaskTree, command: Command, read: Read) {
  const name = command.packageScript;
  const paths = new Set([
    ...(command.definitionFiles ?? []),
    ...implicitNodeDefinition(command.executable, command.args),
  ]);
  if (name !== undefined) {
    const originalScripts = scripts(original, read);
    const source = originalScripts[name];
    requireContract(typeof source === 'string' && source.trim().length > 0, missing);
    for (const line of [originalScripts['pre' + name], source, originalScripts['post' + name]]) {
      if (line === undefined) continue;
      // Only infer a single literal Node entry point. Other shell syntax needs an owner declaration.
      const node =
        typeof line === 'string' && /^node\s+(["']?)([\w./-]+\.[cm]?js)\1$/u.exec(line.trim());
      if (node) for (const path of implicitNodeDefinition('node', [node[2]!])) paths.add(path);
      else
        requireContract(
          command.definitionFiles!.some((path) => path !== 'package.json'),
          'task-check-definition-files-required',
        );
    }
  }
  const ordered = [...paths].sort();
  function observe(tree: TaskTree, root?: string) {
    const value = name === undefined ? null : scripts(tree, read)[name];
    const unsupportedConfig = name !== undefined && root !== undefined ? launcherConfig(root) : [];
    return {
      files: ordered.map((path) => ({ path, version: version(tree, path) })),
      script: typeof value === 'string' && value.trim() ? value : null,
      ...(unsupportedConfig.length ? { unsupportedConfig } : {}),
    };
  }
  const trusted = observe(original);
  requireContract(
    trusted.files.every((file) => file.version !== null),
    missing,
  );
  return { trusted, observe };
}

export function checkAuthority(body: TaskSnapshot) {
  const { project, hostId, owner, generation } = body.input.admission.preparation;
  return {
    projectId: project.projectId,
    hostId,
    owner,
    generation,
    plan: body.input.admission.plan,
    admission: body.admission,
  };
}

// A summary alone cannot turn a refusal, a legacy receipt or another tree's run into a pass.
export function verifyCheckProofs(
  body: TaskSnapshot,
  snapshot: ArtifactRef,
  stage: string,
  record: Record<string, unknown>,
  read: Read,
) {
  const names = stage === 'baseline' ? [body.input.baseline] : body.plan.checks;
  const outcomes = record.outcomes;
  requireContract(
    Array.isArray(outcomes) && outcomes.length === names.length && names.length > 0,
    unconfirmed,
  );
  for (const [index, name] of names.entries()) {
    const row = object(outcomes[index]);
    requireContract(row.name === name && row.status === 'PASS', unconfirmed);
    const proof = object(JSON.parse(read(controlRef(row.proof)).toString('utf8')));
    const command = body.commands[name]!;
    const { trusted, observe } = checkDefinitions(body.tree, command, read);
    const tree = record.tree as TaskTree;
    requireContract(
      proof.kind === 'task-check' &&
        proof.name === name &&
        proof.stage === stage &&
        same(proof.input, body.input) &&
        same(proof.command, command) &&
        proof.status === 'PASS' &&
        proof.execution === 'finished' &&
        proof.code === 0 &&
        proof.signal === null &&
        proof.error === null &&
        object(proof.stop).confirmed === true &&
        same(object(proof.before).files, tree.files) &&
        same(proof.before, proof.after) &&
        same(observe(tree), trusted) &&
        same(proof.provenance, {
          schemaVersion: 1,
          snapshot,
          authority: checkAuthority(body),
          trusted,
          observed: trusted,
          executed: trusted,
          after: trusted,
        }),
      unconfirmed,
    );
  }
}
