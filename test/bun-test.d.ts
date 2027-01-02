declare module "bun:test" {
  export function describe(name: string, fn: () => void | Promise<void>): void;
  export function test(name: string, fn: () => void | Promise<void>, timeoutMs?: number): void;
  export function expect(value: unknown): any;
  export const jest: {
    useFakeTimers(): void;
    useRealTimers(): void;
    advanceTimersByTime(ms: number): void;
    clearAllTimers(): void;
    getTimerCount(): number;
  };
}

declare const Bun: {
  TOML: {
    parse(input: string): unknown;
  };
};
