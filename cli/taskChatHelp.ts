import { fileURLToPath } from 'node:url';

export const chatDiagnostic = fileURLToPath(new URL('../CURRENT-CHAT.md', import.meta.url));

export const temporalStartSyntax =
  'task-chat start --temporal-input <input12.json> --temporal-registration <registration.json> [--prepared-host] [--preview-digest <sha256>] [--template-approval <approval-ref.json>]';
const registrationFlag = '--temporal-registration <registration.json>';
export const temporalReadSyntax = (action: 'status' | 'result') =>
  `task-chat ${action} --workflow-id <workflowId> ${registrationFlag} [--start-receipt <receipt>]`;

export const temporalTaskChatHelp = `Задача Temporal (из корня зарегистрированной рабочей копии)
  ${temporalStartSyntax}
  task-chat preview --prepared-host --workflow-id <workflowId> --input-hash <sha256>
  task-chat start --prepared-host --workflow-id <workflowId> --input-hash <sha256> --preview-digest <sha256> [--template-approval <approval-ref.json>]
  task-chat prepare-template --temporal-input <input12.json> ${registrationFlag}
  task-chat preview --temporal-input <input12.json|prepared-template.json> ${registrationFlag} [--prepared-host]
  ${temporalReadSyntax('status')}
  ${temporalReadSyntax('result')}

Для локальной подготовки передайте сохранённое имя квитанции receipt. Без него выбор должен быть однозначным.
incomplete подтверждает состояние запуска без полного отчёта. При спорной привязке не повторяйте старт.
Подготовка Input12 и регистрации описана в CURRENT-CHAT.md.
prepare-template сохраняет закреплённый итог шаблона. preview показывает его и текст согласия.
start принимает подтверждение шаблона отдельной ссылкой. Temporal исполняет закреплённый маршрут.
Команды с --state доступны для сравнительного запуска из исходников проекта.`;

export function taskChatHelpRequested(args: readonly string[]) {
  return args.length === 1 && (args[0] === '--help' || args[0] === '-h');
}
