export type UsageStage = 'planning' | 'execution' | 'acceptance';

export interface TurnUsage {
  session: string;
  turn: string;
  conflictIds?: string[];
  entries: { id: string; input: number; cached: number; output: number }[];
  complete: boolean;
}

export interface UsageSample {
  attempt: number;
  stage: UsageStage;
  usage: TurnUsage;
}

export interface TokenTotals {
  input: number;
  cached: number;
  output: number;
  total: number;
}

export interface TaskTokenUsage {
  complete: boolean;
  gaps: string[];
  total: TokenTotals | null;
  retries: TokenTotals | null;
  stages: Record<UsageStage, TokenTotals | null>;
  attempts: {
    attempt: number;
    total: TokenTotals | null;
    stages: Record<UsageStage, TokenTotals | null>;
  }[];
}
