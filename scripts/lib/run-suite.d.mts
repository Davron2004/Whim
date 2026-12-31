/** Types for run-suite.mjs (see there): exit 0 means the suite ran to its end. */
export declare function suiteFinished(): void;
export declare function runSuite(outfile: string, options?: { reports?: boolean }): Promise<void>;
