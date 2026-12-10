import type { Connection } from '@temporalio/client';
import type { PrivateTlsFiles } from '../../src/contracts/preparation.js';

export function withBudgetTls<T>(
  target: string,
  save: (
    name: string,
    report: {
      target: string;
      address: string;
      peers: { authorized: boolean; protocol: string; client: string; server: string }[];
    },
  ) => void,
  run: (
    connection: Connection,
    address: string,
    files: PrivateTlsFiles,
    reader: () => PrivateTlsFiles,
    signal: () => PrivateTlsFiles,
  ) => Promise<T>,
): Promise<T>;
