import { isDeepStrictEqual as same } from 'node:util';
import type { artifactStore } from '../adapters/artifacts/files.js';
import type { ArtifactRef } from '../contracts/preparation.js';
import type { LocalTaskInput } from '../contracts/localTask.js';
import type { UsageSample, UsageStage } from '../contracts/taskTokenUsage.js';
import { object, requireContract, text } from '../contracts/project.js';
import { controlRef } from '../policy/readerControl.js';
import { localTaskKey, parseLocalTask } from '../policy/localTask.js';
import { parseTurnUsage, taskTokenUsage } from '../policy/taskTokenUsage.js';

type Row = Record<string, unknown>;
const invalid = 'token-usage-evidence';
function rows(value: unknown): unknown[] {
  requireContract(Array.isArray(value), invalid);
  return value;
}
function turns(record: Row) {
  const usage = object(record.tokenUsage);
  requireContract(usage.schemaVersion === 1, invalid);
  return rows(usage.turns);
}

// Follow only the terminal receipts of the authenticated task. Never scan the shared store.
export function readTaskTokenUsage(
  store: Pick<ReturnType<typeof artifactStore>, 'read'>,
  initial: LocalTaskInput,
  evidence: {
    result?: ArtifactRef;
    checkpoint?: ArtifactRef | null;
    history: ArtifactRef[];
    commands: ArtifactRef[];
  },
) {
  const samples: UsageSample[] = [],
    gaps: string[] = [];
  const read = (ref: unknown) =>
    object(JSON.parse(store.read(controlRef(ref)).toString('utf8')) as unknown);
  function inspect(code: string, action: () => void) {
    try {
      action();
    } catch {
      gaps.push(code);
    }
  }
  const attempts = new Set<number>();
  const seen = new Set<string>();
  const verified = new Map<string, LocalTaskInput>();
  function bound(raw: unknown) {
    const input = parseLocalTask(raw);
    requireContract(input.schemaVersion === 12, invalid);
    const chain: { key: string; next: LocalTaskInput; transition: Row }[] = [];
    let cursor = input;
    while (cursor.continuation.previous !== null) {
      const key = cursor.continuation.previous.sha256;
      if (verified.has(key)) {
        requireContract(same(verified.get(key), cursor), invalid);
        break;
      }
      const transition = read(cursor.continuation.previous);
      const prior = parseLocalTask(transition.input);
      requireContract(
        ['task-execution-continuation', 'task-human-execution-control'].includes(
          String(transition.kind),
        ) &&
          prior.schemaVersion === 12 &&
          prior.continuation.attempt + 1 === cursor.continuation.attempt &&
          localTaskKey(cursor) === localTaskKey(initial) &&
          same(cursor.admission.preparation.project, initial.admission.preparation.project) &&
          cursor.admission.preparation.hostId === initial.admission.preparation.hostId &&
          cursor.admission.preparation.owner === initial.admission.preparation.owner &&
          cursor.admission.preparation.generation === initial.admission.preparation.generation,
        invalid,
      );
      const human = transition.kind === 'task-human-execution-control';
      const proposal = human ? object(transition.next) : transition;
      requireContract(
        !human || (transition.replan === true && proposal.attempt === cursor.continuation.attempt),
        invalid,
      );
      requireContract(
        same(cursor, {
          ...prior,
          admission: proposal.admission,
          startAdmission: proposal.startAdmission ?? prior.startAdmission,
          continuation: cursor.continuation,
        }),
        invalid,
      );
      chain.push({ key, next: cursor, transition });
      cursor = prior;
    }
    if (cursor.continuation.previous === null) requireContract(same(cursor, initial), invalid);
    for (const { key, next, transition } of chain.reverse()) {
      verified.set(key, next);
      inspect(invalid, () => {
        if (transition.kind === 'task-execution-continuation')
          held(transition.held, transition.input);
        else technical(transition.input, object(transition.context).technical);
      });
    }
    return input;
  }
  function collect(raw: unknown, records: unknown, expected: readonly UsageStage[]) {
    const input = bound(raw),
      attempt = input.continuation.attempt;
    attempts.add(attempt);
    const gap = (stage: UsageStage) => 'token-usage-evidence:' + attempt + ':' + stage;
    const found = new Set<UsageStage>();
    for (const ref of rows(records))
      inspect(invalid, () => {
        const record = read(ref);
        if (record.kind === 'task-writer-answer') {
          found.add('execution');
          inspect(gap('execution'), () => {
            requireContract(same(record.input, input), invalid);
            const session = text(object(read(record.created).identity).session);
            const profiles = rows(record.effectiveProfiles),
              usage = turns(record);
            requireContract(profiles.length === 3 && usage.length === profiles.length, invalid);
            for (const [index, raw] of usage.entries())
              inspect(gap('execution'), () => {
                const item = parseTurnUsage(raw),
                  profile = read(profiles[index]);
                requireContract(
                  profile.kind === 'task-effective-profile' &&
                    profile.session === session &&
                    item.session === session &&
                    profile.turnId === item.turn,
                  invalid,
                );
                samples.push({ attempt, stage: 'execution', usage: item });
              });
          });
          return;
        }
        if (record.kind !== 'reader-review-result') return;
        const review = object(record.input),
          plan = read(record.plan);
        requireContract(
          same(review.preparation, input.admission.preparation) &&
            plan.kind === 'reader-review-plan' &&
            same(plan.input, review),
          invalid,
        );
        const stage = object(plan.request).phase;
        requireContract(stage === 'planning' || stage === 'acceptance', invalid);
        const phase: UsageStage = stage;
        found.add(phase);
        const reports = rows(record.reports).map(object);
        for (const rawDecision of rows(plan.decisions)) {
          const decision = object(rawDecision);
          if (decision.action === 'not-applicable' || decision.action === 'reuse') continue;
          inspect(gap(stage), () => {
            const report = reports.find((row) => row.roleId === decision.roleId)!;
            const answer = read(report.answer);
            requireContract(
              decision.action === 'review' &&
                report.source === 'review' &&
                answer.kind === 'reader-answer' &&
                same(answer.input, decision.input) &&
                same(object(answer.input).preparation, review.preparation),
              invalid,
            );
            function add(row: Row) {
              // A restarted reader can lose the link to its preceding session.
              if (row.attempt !== 0) gaps.push(gap(phase));
              const usage = turns(row).map(parseTurnUsage);
              requireContract(
                row.roleId === decision.roleId &&
                  same(row.prepared, answer.prepared) &&
                  row.session === answer.session &&
                  usage.length === 1 &&
                  usage[0]!.session === answer.session &&
                  usage[0]!.turn === object(row.observed).id,
                invalid,
              );
              samples.push({ attempt, stage: phase, usage: usage[0]! });
            }
            inspect(gap(stage), () => add(answer));
            const load = read(answer.load);
            requireContract(load.kind === 'reader-load', invalid);
            add(load);
          });
        }
      });
    for (const stage of expected) if (!found.has(stage)) gaps.push(gap(stage));
  }
  function technical(input: unknown, value: unknown) {
    const proof = object(value);
    requireContract(same(proof.input, input), invalid);
    collect(input, proof.records, ['planning', 'execution', 'acceptance']);
  }
  function held(raw: unknown, expected?: unknown) {
    const ref = controlRef(raw);
    const receipt = read(ref);
    requireContract(
      receipt.kind === 'task-execution-held' &&
        (expected === undefined || same(receipt.input, expected)),
      invalid,
    );
    if (seen.has(ref.sha256)) return;
    seen.add(ref.sha256);
    const progress = object(receipt.progress),
      phase = text(progress.phase);
    if (
      [
        'planning',
        'writing',
        'acceptance',
        'template-planning',
        'template-acceptance',
        'template-output-unknown',
      ].includes(phase)
    )
      gaps.push('token-usage-interrupted');

    const required: UsageStage[] = [];
    if (
      [
        'candidate-checks',
        'integration',
        'integrated-checks',
        'acceptance',
        'template-acceptance',
      ].includes(phase)
    )
      required.push('planning', 'execution');
    else if (['preparing', 'baseline', 'writing'].includes(phase)) required.push('planning');
    collect(receipt.input, progress.records, required);
  }
  for (const ref of evidence.history) inspect(invalid, () => held(ref));
  for (const ref of evidence.commands)
    inspect(invalid, () => {
      const command = read(ref);
      if (command.kind === 'task-human-execution-control')
        technical(command.input, object(command.context).technical);
    });
  if (evidence.result !== undefined)
    inspect(invalid, () => {
      const result = read(evidence.result);
      requireContract(result.kind === 'local-task-result' && result.complete === true, invalid);
      const seal = read(result.humanCompletion),
        request = object(seal.request);
      requireContract(
        seal.kind === 'task-human-completion-seal' && same(request.input, result.input),
        invalid,
      );
      technical(result.input, request.technical);
    });
  else {
    gaps.push('token-usage-cancelled');
    if (evidence.checkpoint)
      inspect(invalid, () => {
        const checkpoint = read(evidence.checkpoint);
        requireContract(
          checkpoint.kind === 'task-human-checkpoint' &&
            checkpoint.schemaVersion === 2 &&
            same(checkpoint.initial, initial),
          invalid,
        );
        const wait = object(checkpoint.wait);
        if (wait.kind === 'human-gates') technical(checkpoint.input, checkpoint.technical);
        else {
          requireContract(wait.kind === 'execution-held', invalid);
          held(wait.held, checkpoint.input);
        }
      });
  }
  return taskTokenUsage(samples, gaps, attempts);
}
