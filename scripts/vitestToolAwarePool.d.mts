import type { PoolRunnerInitializer, TestSpecification, Vitest } from 'vitest/node';
export function registerOrdinarySuites(ctx: Vitest, suites: readonly TestSpecification[]): void;
declare const pool: PoolRunnerInitializer;
export default pool;
