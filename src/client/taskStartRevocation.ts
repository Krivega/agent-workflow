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

export function revocationWarning(binding: Pick<StartScope, 'preparationId' | 'summaryRevision'>) {
  return `Подготовка ${binding.preparationId}, редакция сводки ${binding.summaryRevision}. Отзыв действует с момента подтверждённого приёма на хосте. До приёма запуск ещё возможен. Если отправка уже допущена, потребуется отдельно подтвердить остановку.`;
}

export function revocationPreview(binding: StartScope & { threadId: string; workspace: string }) {
  return {
    warning: revocationWarning(binding),
    revoke: 'Отзываю запуск ' + digest(taskHumanCanonical(binding)).slice(0, 32),
  };
}

export function revocationMessage(
  receipt: {
    acceptedAtMs: number | null;
    delayMs: number | null;
    mayHaveSent: boolean | null;
    startNonce: string | null;
    delivery?: 'unknown' | 'received' | 'held-run-ended' | 'run-ended-after-admission';
  } | null,
  waitedMs: number | null,
  pendingAction = 'Запуск ещё возможен.',
) {
  const duration = receipt === null ? waitedMs : receipt.delayMs;
  const delay =
    duration !== null && Number.isSafeInteger(duration) && duration >= 0
      ? `${duration} мс`
      : receipt === null
        ? 'неизвестна, нет местного замера ожидания'
        : receipt.acceptedAtMs === null
          ? 'неизвестна, нет подтверждённого замера при приёме'
          : 'неизвестна, нет сопоставимых отметок времени сообщения и приёма';
  if (receipt === null)
    return `Приём отзыва хостом не подтверждён. Длительность ожидания ${delay}. ${pendingAction}`;
  const accepted = `Хост принял отзыв. Задержка до приёма ${delay}. `;
  if (receipt.delivery === 'run-ended-after-admission')
    return (
      accepted +
      'Исходный Run принял запрет и завершился. Хост уже записал первый допуск. Сверьте начало действия и остановку каждого исполнителя без повтора.'
    );
  if (receipt.delivery === 'held-run-ended')
    return (
      accepted +
      'По истории Temporal исходный Run принял запрет и завершился до первого действия. Запрет сохраняется. Остановку других исполнителей проверьте отдельно.'
    );
  if (receipt.delivery === 'received')
    return (
      accepted +
      'Temporal записал запрет в историю исходного Run. Завершение Run и остановка исполнителей пока не подтверждены.'
    );
  if (receipt.delivery === 'unknown')
    return (
      accepted +
      'Доставка запрета в исходный Run и остановка исполнителей пока не подтверждены. Сверьте историю и журнал отправителя без повторного запуска.'
    );
  const action =
    receipt.mayHaveSent === null
      ? 'Хост запретил новые действия. Неизвестно, была ли допущена отправка. Сверьте исход без повтора' +
        (receipt.startNonce === null ? '' : ' по номеру ' + receipt.startNonce) +
        '. Передайте запрет исполнителям. Остановка не подтверждена.'
      : receipt.mayHaveSent
        ? `Хост запретил новые действия. Сверьте исход отправки ${receipt.startNonce} без повтора и передайте запрет исполнителям. Остановка не подтверждена.`
        : 'Запуск запрещён. Отправка не допущена.';
  return accepted + action;
}
