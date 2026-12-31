/** Types for console-guard.mjs (see there): an unexpected console.error or console.warn fails its test. */
export declare function guardConsole(printed?: readonly RegExp[]): void;
export declare function expectConsole(pattern: RegExp): void;
export declare function takeConsoleProblems(): string[];
