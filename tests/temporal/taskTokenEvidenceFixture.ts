import type { HumanManagedTaskInput } from '../../src/contracts/localTask.js';
import type { ArtifactRef } from '../../src/contracts/preparation.js';

export function tokenEvidence(input: HumanManagedTaskInput, save: (value: unknown) => ArtifactRef) {
  const attempt = input.continuation.attempt;
  function usage(session: string, turn: string, total: number) {
    return {
      session,
      turn,
      complete: true,
      entries: [{ id: turn, input: total - 1, cached: 1, output: 1 }],
    };
  }
  const preparation = input.admission.preparation;
  function review(phase: 'planning' | 'acceptance', total: number) {
    const session = phase + attempt,
      roleId = 'reviewer';
    const request = { phase },
      review = { preparation, request: save(request), reviewId: phase, schemaVersion: 1 };
    const scoped = {
      preparation,
      roleId,
      reviewId: phase,
      review: save({ phase }),
      schemaVersion: 2,
    };
    const record = (kind: string, turn: string, cost: number) => ({
      kind,
      session,
      roleId,
      attempt: 0,
      observed: { id: turn },
      tokenUsage: { schemaVersion: 1, turns: [usage(session, turn, cost)] },
    });
    const load = save(record('reader-load', 'load', 2));
    const answer = save({ ...record('reader-answer', 'answer', total - 2), input: scoped, load });
    const plan = save({
      kind: 'reader-review-plan',
      input: review,
      request,
      decisions: [{ roleId, action: 'review', input: scoped }],
    });
    return {
      kind: 'reader-review-result',
      input: review,
      plan,
      complete: true,
      reports: [{ roleId, source: 'review', answer }],
    };
  }
  const session = 'writer' + attempt;
  const turns = ['profile', 'load', 'implement'].map((turn, i) =>
    usage(session, turn, [2, 3, 15][i]!),
  );
  const writer = {
    kind: 'task-writer-answer',
    input,
    created: save({ identity: { session } }),
    effectiveProfiles: turns.map(({ turn }) =>
      save({ kind: 'task-effective-profile', session, turnId: turn }),
    ),
    tokenUsage: { schemaVersion: 1, turns },
  };
  const planning = review('planning', 10),
    acceptance = review('acceptance', 30);
  const records = [save({ kind: 'task-checks' }), save(planning), save(writer), save(acceptance)];
  const technical = { input, records };
  function result(rows = records) {
    const humanCompletion = save({
      kind: 'task-human-completion-seal',
      request: { input, technical: { input, records: rows } },
    });
    return save({ kind: 'local-task-result', input, humanCompletion, complete: true });
  }
  return { writer, planning, acceptance, records, technical, result };
}
