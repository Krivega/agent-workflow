import { digest } from '../adapters/artifacts/files.js';
import type { ArtifactRef } from '../contracts/preparation.js';
import type { TaskHumanTarget } from '../contracts/taskHuman.js';
import { taskHumanCanonical } from '../policy/taskHuman.js';

export interface StartScope {
  target: TaskHumanTarget;
  preparationId: string;
  summaryRevision: number;
  summary: ArtifactRef;
  // Allocated before asking, even if the final admission receipt is never issued.
  consentId: string;
}

export function revocationPreview(binding: StartScope & { threadId: string; workspace: string }) {
  return {
    warning: `Подготовка ${binding.preparationId}, редакция сводки ${binding.summaryRevision}. Отзыв действует с момента подтверждённого приёма на хосте. До приёма запуск ещё возможен. Если отправка уже допущена, потребуется отдельно подтвердить остановку.`,
    revoke: 'Отзываю запуск ' + digest(taskHumanCanonical(binding)).slice(0, 32),
  };
}

export function revocationMessage(
  receipt: { delayMs: number | null; mayHaveSent: boolean; startNonce: string | null } | null,
  waitedMs: number | null,
) {
  const duration = receipt === null ? waitedMs : receipt.delayMs;
  const delay =
    duration !== null && Number.isSafeInteger(duration) && duration >= 0
      ? `${duration} мс`
      : 'неизвестна';
  if (receipt === null)
    return `Приём отзыва хостом не подтверждён. Длительность ожидания ${delay}. Запуск ещё возможен.`;
  const action = receipt.mayHaveSent
    ? `Хост запретил новые действия. Сверьте исход отправки ${receipt.startNonce} без повтора и передайте запрет исполнителям. Остановка не подтверждена.`
    : 'Запуск запрещён. Отправка не допущена.';
  return `Хост принял отзыв. Задержка до приёма ${delay}. ${action}`;
}
