import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { buildPoseidon } from 'circomlibjs';
import * as snarkjs from 'snarkjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const ZKP_MERKLE_DEPTH = 10;
export const ZKP_MAX_LEAVES = 1 << ZKP_MERKLE_DEPTH; // 1024 voters per election
export const BN254_SCALAR_FIELD =
  21888242871839275222246405745257275088548364400416034343698204186575808495617n;

type PoseidonInstance = Awaited<ReturnType<typeof buildPoseidon>>;

let poseidonPromise: Promise<PoseidonInstance> | null = null;
let cachedZeroHashes: bigint[] | null = null;
let cachedVerificationKey: Record<string, unknown> | null = null;

async function getPoseidon(): Promise<PoseidonInstance> {
  if (!poseidonPromise) {
    poseidonPromise = buildPoseidon();
  }
  return poseidonPromise;
}

export async function poseidonHash2(left: bigint, right: bigint): Promise<bigint> {
  const poseidon = await getPoseidon();
  const res = poseidon([left, right]);
  return BigInt(poseidon.F.toString(res));
}

export function parseFieldElement(raw: string | number | bigint): bigint | null {
  try {
    const str = String(raw ?? '').trim();
    if (!str) return null;
    const val = BigInt(str);
    if (val <= 0n || val >= BN254_SCALAR_FIELD) return null;
    return val;
  } catch {
    return null;
  }
}

export async function getZeroHashes(): Promise<bigint[]> {
  if (cachedZeroHashes) return cachedZeroHashes;
  const zeros: bigint[] = [0n];
  for (let level = 0; level < ZKP_MERKLE_DEPTH; level++) {
    zeros.push(await poseidonHash2(zeros[level], zeros[level]));
  }
  cachedZeroHashes = zeros;
  return cachedZeroHashes;
}

export interface MerkleProofResult {
  depth: number;
  leafIndex: number;
  leafCount: number;
  root: string;
  pathElements: string[];
  pathIndices: number[];
}

export async function computeMerkleTreeAndProof(
  orderedCommitments: string[],
  targetLeafIndex?: number
): Promise<{
  root: string;
  leafCount: number;
  proof: MerkleProofResult | null;
}> {
  if (orderedCommitments.length > ZKP_MAX_LEAVES) {
    throw new Error('MERKLE_TREE_FULL');
  }

  const zeros = await getZeroHashes();
  if (orderedCommitments.length === 0) {
    return {
      root: zeros[ZKP_MERKLE_DEPTH].toString(),
      leafCount: 0,
      proof: null,
    };
  }

  let currentLevel: bigint[] = orderedCommitments.map((c) => BigInt(c));
  const levels: bigint[][] = [currentLevel];

  for (let depth = 0; depth < ZKP_MERKLE_DEPTH; depth++) {
    const nextLevel: bigint[] = [];
    for (let i = 0; i < currentLevel.length; i += 2) {
      const left = currentLevel[i];
      const right = i + 1 < currentLevel.length ? currentLevel[i + 1] : zeros[depth];
      nextLevel.push(await poseidonHash2(left, right));
    }
    currentLevel = nextLevel;
    levels.push(currentLevel);
  }

  const root = levels[ZKP_MERKLE_DEPTH][0].toString();
  let proof: MerkleProofResult | null = null;

  if (
    typeof targetLeafIndex === 'number' &&
    targetLeafIndex >= 0 &&
    targetLeafIndex < orderedCommitments.length
  ) {
    const pathElements: string[] = [];
    const pathIndices: number[] = [];
    let idx = targetLeafIndex;
    for (let depth = 0; depth < ZKP_MERKLE_DEPTH; depth++) {
      const isRight = idx % 2 === 1;
      const siblingIdx = isRight ? idx - 1 : idx + 1;
      const sibling =
        siblingIdx < levels[depth].length ? levels[depth][siblingIdx] : zeros[depth];
      pathElements.push(sibling.toString());
      pathIndices.push(isRight ? 1 : 0);
      idx = Math.floor(idx / 2);
    }
    proof = {
      depth: ZKP_MERKLE_DEPTH,
      leafIndex: targetLeafIndex,
      leafCount: orderedCommitments.length,
      root,
      pathElements,
      pathIndices,
    };
  }

  return {
    root,
    leafCount: orderedCommitments.length,
    proof,
  };
}

export async function isValidHistoricalMerkleRoot(
  orderedCommitments: string[],
  targetRoot: string
): Promise<boolean> {
  if (orderedCommitments.length === 0) return false;
  const target = BigInt(targetRoot).toString();
  for (let len = orderedCommitments.length; len >= 1; len--) {
    const { root } = await computeMerkleTreeAndProof(orderedCommitments.slice(0, len));
    if (root === target) return true;
  }
  return false;
}

export interface SolidityGroth16Proof {
  pA: [string, string];
  pB: [[string, string], [string, string]];
  pC: [string, string];
}

export interface SnarkJsProofInput {
  pi_a?: string[];
  pi_b?: string[][];
  pi_c?: string[];
  pA?: string[];
  pB?: string[][];
  pC?: string[];
}

export function normalizeProofForSolidity(input: SnarkJsProofInput): SolidityGroth16Proof {
  if (input.pA && input.pB && input.pC) {
    if (
      input.pA.length !== 2 ||
      input.pB.length !== 2 ||
      input.pB[0].length !== 2 ||
      input.pB[1].length !== 2 ||
      input.pC.length !== 2
    ) {
      throw new Error('INVALID_PROOF_FORMAT');
    }
    return {
      pA: [BigInt(input.pA[0]).toString(), BigInt(input.pA[1]).toString()],
      pB: [
        [BigInt(input.pB[0][0]).toString(), BigInt(input.pB[0][1]).toString()],
        [BigInt(input.pB[1][0]).toString(), BigInt(input.pB[1][1]).toString()],
      ],
      pC: [BigInt(input.pC[0]).toString(), BigInt(input.pC[1]).toString()],
    };
  }

  // Standard snarkjs proof format: note Fq2 coordinate swap for Ethereum bn128 precompile
  if (
    !input.pi_a ||
    input.pi_a.length < 2 ||
    !input.pi_b ||
    input.pi_b.length < 2 ||
    input.pi_b[0].length < 2 ||
    input.pi_b[1].length < 2 ||
    !input.pi_c ||
    input.pi_c.length < 2
  ) {
    throw new Error('INVALID_PROOF_FORMAT');
  }

  return {
    pA: [BigInt(input.pi_a[0]).toString(), BigInt(input.pi_a[1]).toString()],
    pB: [
      [BigInt(input.pi_b[0][1]).toString(), BigInt(input.pi_b[0][0]).toString()],
      [BigInt(input.pi_b[1][1]).toString(), BigInt(input.pi_b[1][0]).toString()],
    ],
    pC: [BigInt(input.pi_c[0]).toString(), BigInt(input.pi_c[1]).toString()],
  };
}

export function solidityProofToSnarkJs(proof: SolidityGroth16Proof): Record<string, unknown> {
  return {
    pi_a: [proof.pA[0], proof.pA[1], '1'],
    pi_b: [
      [proof.pB[0][1], proof.pB[0][0]],
      [proof.pB[1][1], proof.pB[1][0]],
      ['1', '0'],
    ],
    pi_c: [proof.pC[0], proof.pC[1], '1'],
    protocol: 'groth16',
    curve: 'bn128',
  };
}

export function loadVerificationKey(): Record<string, unknown> {
  if (cachedVerificationKey) return cachedVerificationKey;
  const vkPath = path.resolve(__dirname, '../../public/zkp/verification_key.json');
  const raw = fs.readFileSync(vkPath, 'utf-8');
  cachedVerificationKey = JSON.parse(raw) as Record<string, unknown>;
  return cachedVerificationKey;
}

export async function verifyGroth16VoteProof(params: {
  proof: SolidityGroth16Proof;
  merkleRoot: string;
  nullifierHash: string;
  electionId: number | bigint;
  candidateId: number | bigint;
}): Promise<boolean> {
  try {
    const vk = loadVerificationKey();
    const snarkProof = solidityProofToSnarkJs(params.proof);
    const publicSignals = [
      BigInt(params.merkleRoot).toString(),
      BigInt(params.nullifierHash).toString(),
      BigInt(params.electionId).toString(),
      BigInt(params.candidateId).toString(),
    ];
    return await snarkjs.groth16.verify(vk, publicSignals, snarkProof);
  } catch {
    return false;
  }
}
