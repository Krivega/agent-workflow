import { requireContract } from '../contracts/project.js';

const daysAfterClosure = 30;
const durationMs = daysAfterClosure * 24 * 60 * 60 * 1000;

export const reportAvailability = Object.freeze({
  daysAfterClosure,
  terms:
    'Условие запуска. Хост обязан по запросу выдать полный отчёт с приложением получателю с действующими правами. ' +
    'Обязательство действует всё время работы и ещё ' +
    daysAfterClosure +
    ' суток по 24 часа после окончательного закрытия всей задачи, до последней миллисекунды срока включительно. ' +
    'Срок отсчитывается от подтверждённого времени закрытия. Смена Run отсчёт не запускает. ' +
    'После срока хост выдаёт всё подтверждаемое и указывает утраты. Истечение срока не разрешает удаление. ' +
    'Готовность испытательного хоста выполнить это условие требует отдельной проверки.',
});

function checkTime(ms: number) {
  requireContract(Number.isSafeInteger(ms) && ms >= 0, 'report-availability-time');
}

// The caller must establish final closure of the whole task from primary evidence.
// Until then pass null, including across Run transitions. This measures the
// obligation only. Neither access rights nor actual availability follow from it.
export function reportAvailabilityWindow(confirmedTaskClosedAtMs: number | null, nowMs: number) {
  checkTime(nowMs);
  if (confirmedTaskClosedAtMs === null) return { requiredThroughMs: null, required: true };
  checkTime(confirmedTaskClosedAtMs);
  const requiredThroughMs = confirmedTaskClosedAtMs + durationMs;
  checkTime(requiredThroughMs);
  return { requiredThroughMs, required: nowMs <= requiredThroughMs };
}
