declare module 'circomlibjs' {
  export interface PoseidonHashFunction {
    (inputs: ReadonlyArray<bigint | number | string>): Uint8Array;
    F: {
      toString(value: Uint8Array): string;
    };
  }
  export function buildPoseidon(): Promise<PoseidonHashFunction>;
}

declare module 'snarkjs' {
  export namespace groth16 {
    export function verify(
      vKey: Record<string, unknown>,
      publicSignals: ReadonlyArray<string>,
      proof: Record<string, unknown>
    ): Promise<boolean>;

    export function fullProve(
      input: Record<string, unknown>,
      wasmFile: string,
      zkeyFile: string
    ): Promise<{
      proof: Record<string, unknown>;
      publicSignals: string[];
    }>;
  }
}
